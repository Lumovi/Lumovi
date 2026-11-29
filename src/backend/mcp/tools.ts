/**
 * The tools Lumovi gives AI assistants over MCP: reading clusters, and asking
 * to change them, as the person's AI permissions say (under a server's
 * administrator's rules). What they hide is as good as gone: a hidden
 * namespace isn't there. A change is first tried as a dry run (so the API
 * server checks it, and the person's access), then shown in Lumovi with what
 * it changes and its kubectl command, and made only once the person approves,
 * unless their permissions let assistants change it without asking.
 */
import { randomUUID } from 'node:crypto'
import { eventCount, firstSeen, lastSeen } from '@shared/events'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from '@modelcontextprotocol/sdk/types.js'
import { LineCounter, parseAllDocuments } from 'yaml'
import { z } from 'zod'
import {
  clusterForAssistant,
  decider,
  stricter,
  type AiDecision,
  type AiPolicy,
  type AiSource,
  type AiTarget,
} from '@shared/ai-permissions'
import { cappedByAccess, type AccessDecision } from '@shared/access'
import type {
  ChangeRequest,
  KubeError,
  KubeErrorCode,
  KubeObject,
  Result,
  RolloutKind,
} from '@shared/api'
import type { ChangeProposal, ProposalOutcome } from '@shared/assistants'
import type { AuditApproval, AuditDetail, AuditOutcome } from '@shared/audit'
import { kubectl, objectArg } from '@shared/kubectl'
import { taintsDiff, taintsSaid } from '@shared/taints'
import {
  isBuiltinKind,
  kindFor,
  type BuiltinKind,
  type ResourceDefinition,
  type ResourceKind,
} from '@shared/resources'
import { describeChange, errorAbout, isRefusal, outcomeOf } from '../audit/describe'
import type { Recorder } from '../audit/recorder'
import type { KubeService } from '../kube/service'
import { addsSecretReads, NamespaceLabels } from './access'
import { APPROVAL_TIMEOUT_MS, approvalTime, WAIT_SLICE_MS, type Approvals } from './approvals'
import { fitted, LEVELS, linesOf } from './log-lines'
import {
  errorLines,
  findProblems,
  MAX_PROBLEMS,
  MAX_RISKY,
  type Failing,
  type Problems,
} from './problems'
import {
  age,
  changesOf,
  describeStatus,
  fieldsOf,
  involved,
  readable,
  readableChange,
  resolvedBy,
  rollouts,
  row,
  statusOf,
  withoutLongAnnotations,
  yaml,
} from './present'

/** What a tool's call comes with: its signal, and a way to tell its caller how it's going. */
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>

/** What the tools work with, wherever Lumovi runs. */
export interface ToolContext {
  kube: KubeService
  /** The assistant calling, as Lumovi shows it: "Claude Code". */
  client(): string
  /**
   * What it may do, and where: the person's AI permissions, under the administrator's rules.
   * Read on each call, so a change to them applies at once.
   */
  policy(): AiPolicy
  /**
   * On a server: what the person may do themselves, which their assistants never do more than.
   * Read on each call, as `policy` is.
   */
  access?(): {
    decide: (target: AiTarget) => AccessDecision
    /** Whether they may use assistants somewhere in a cluster (its namespaces decide each). */
    somewhere: (cluster: AiTarget['cluster']) => boolean
  }
  /** Where its changes wait for the person's answer. */
  approvals: Pick<Approvals, 'ask' | 'wait'>
  /** What became of a change it asked for, for the activity log. */
  outcome(outcome: ProposalOutcome): void
  /** The audit log, as the assistant (acting as the person) records to it. */
  audit: Recorder
  /** Where the person answers, for assistants to tell them: a server's address. */
  appUrl?: string
}

/** kubectl's short names for the built-in kinds (discovery has custom resources'). */
const SHORT_NAMES: Record<string, string[]> = {
  Pod: ['po'],
  Service: ['svc'],
  Deployment: ['deploy'],
  ReplicaSet: ['rs'],
  StatefulSet: ['sts'],
  DaemonSet: ['ds'],
  CronJob: ['cj'],
  ConfigMap: ['cm'],
  Namespace: ['ns'],
  Node: ['no'],
  PersistentVolume: ['pv'],
  PersistentVolumeClaim: ['pvc'],
  Ingress: ['ing'],
  Endpoints: ['ep'],
  ServiceAccount: ['sa'],
  HorizontalPodAutoscaler: ['hpa'],
  PodDisruptionBudget: ['pdb'],
  NetworkPolicy: ['netpol'],
  StorageClass: ['sc'],
  CustomResourceDefinition: ['crd', 'crds'],
  Event: ['ev'],
  LimitRange: ['limits'],
  ResourceQuota: ['quota'],
  PriorityClass: ['pc'],
  ReplicationController: ['rc'],
}

/** The field manager Lumovi applies manifests as. */
export const FIELD_MANAGER = 'lumovi'
const MAX_ITEMS = 500
const MAX_LOG_LINES = 2_000
const MAX_LOG_BYTES = 256 * 1024
/** The most of a log an answer holds, in characters: past it, its first and last lines. */
const ANSWER_CHARS = 48_000
/** How long list_clusters waits for each cluster to answer: past it, it's said not to. */
const ANSWER_WITHIN_MS = 3_000
/** Failing containers whose last run find_problems reads the last error lines of. */
const MAX_LAST_RUNS = 10
/** How long find_in_clusters waits for each cluster: past it, it's said not to have answered. */
const FIND_WITHIN_MS = 5_000
/** The most find_in_clusters lists of one cluster's. */
const MAX_FOUND = 100
/** What find_in_clusters looks through, unless asked for a kind: places, and what runs there. */
const FOUND_KINDS: readonly BuiltinKind[] = [
  'Namespace',
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'CronJob',
  'Service',
]
/** Workloads that keep a rollout history. */
const ROLLOUT_KINDS: readonly RolloutKind[] = ['Deployment', 'StatefulSet', 'DaemonSet']
const WAIT = approvalTime()

const cluster = z
  .string()
  .min(1)
  .describe('The cluster: a context’s name, as list_clusters gives them.')
const kind = z
  .string()
  .min(1)
  .describe(
    'A kind, as kubectl takes it: Deployment, pods, svc, or a custom resource’s (Certificate, certificates.cert-manager.io).',
  )
const reason = z
  .string()
  .min(1)
  .max(1_000)
  .describe(
    'Why: one or two sentences the person reads before approving it, about what’s wrong and how this helps.',
  )

const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] })

/** The most any answer holds, in characters: what an assistant's tool result can take. */
const MOST_CHARS = 64_000

/**
 * An answer as a tool result holds it: whole where it fits; else cut at a line, saying how much
 * was left out and how to ask for less. (The tools that can be too long fit their own answers
 * first, better than a cut: this is what holds for every answer whatever it is.)
 */
function within(result: CallToolResult): CallToolResult {
  const [first, ...rest] = result.content
  if (first?.type !== 'text' || first.text.length <= MOST_CHARS) return result
  const at = first.text.lastIndexOf('\n', MOST_CHARS - 200)
  const kept = first.text.slice(0, at > 0 ? at : MOST_CHARS - 200)
  const said = `${kept}\n# … ${first.text.length - kept.length} more characters left out: ask for less (a namespace, a limit, a name, fields).`
  // (The same result, with its marks: what it was is decided by what it is.)
  first.text = said
  return Object.assign(result, { content: [first, ...rest] })
}
const failed = (message: string): CallToolResult => ({ ...text(message), isError: true })

/** What Lumovi didn't let it do (not what failed): the audit log says it was refused. */
const refusals = new WeakSet<CallToolResult>()
const refused = (message: string): CallToolResult => {
  const result = failed(message)
  refusals.add(result)
  return result
}

/** A change still waiting for the person's answer: the call asked, and that's all so far. */
const waitings = new WeakSet<CallToolResult>()

/** What came to nothing, nobody's doing (unanswered, or withdrawn): recorded as cancelled. */
const cancellations = new WeakSet<CallToolResult>()
const cancelled = (message: string): CallToolResult => {
  const result = failed(message)
  cancellations.add(result)
  return result
}

/**
 * Not allowed, thrown: the assistant reads `message` (a hidden namespace's "not found", as
 * the API would say), and the audit log why it really was (`why`).
 */
class Refusal extends Error {
  constructor(
    message: string,
    readonly why?: string,
  ) {
    super(message)
  }
}

/** The cluster's own error, as it said it: refused where it doesn't allow it. */
class ClusterError extends Error {
  constructor(
    message: string,
    readonly code: KubeErrorCode,
  ) {
    super(message)
  }
}

/** A tool's arguments, as the audit log keeps them: what it was asked for, not what it was given. */
function argumentsOf(input: Record<string, unknown>): Record<string, AuditDetail> {
  return Object.fromEntries(
    Object.entries(input)
      // A manifest is what's applied: its own event says what, not its contents. (The rest are
      // all text, numbers, and yes or no.)
      .filter(([key, value]) => key !== 'manifest' && value !== undefined),
  ) as Record<string, AuditDetail>
}

/** Who says it may not: the person's permissions, a rule of theirs, or the administrator's. */
function because(from: AiSource): string {
  if (from.kind === 'default') return 'the person’s AI permissions say so'
  if (from.kind === 'access') {
    const named = from.names.map((name) => `“${name}”`).join(', ')
    return `Lumovi’s admins don’t let the person${named ? ` (${named})` : ''}`
  }
  const named = from.names.map((name) => `“${name}”`).join(', ')
  return from.kind === 'rule'
    ? `the person’s AI permissions say so (${named})`
    : `this server’s administrator says so (${named})`
}

/** Why it may not read a namespace's Secrets. */
const secretsHidden = (namespace: string, access: AiDecision) =>
  `Lumovi doesn’t show AI assistants the Secrets in ${namespace}: ${because(access.secrets.from)}.`

/** A cluster call's data, or its error, for the assistant to read. */
function data<T>(result: Result<T>): T {
  if (!result.ok) throw new ClusterError(result.error.message, result.error.code)
  return result.data
}

/**
 * Whether a node's manifest sets nothing but what the node has already, its taints aside: each of
 * its fields (but its identity and spec.taints) as the node has it (maps as far as they go, as an
 * apply merges them; lists and values whole).
 */
function onlyTaints(manifest: Record<string, unknown>, node: KubeObject): boolean {
  const { apiVersion: _version, kind: _kind, ...rest } = manifest
  const metadata = { ...(rest.metadata as Record<string, unknown>) }
  delete metadata.name
  const spec = { ...(rest.spec as Record<string, unknown>) }
  delete spec.taints
  const has = (given: unknown, there: unknown): boolean =>
    typeof given === 'object' && given !== null && !Array.isArray(given)
      ? typeof there === 'object' &&
        there !== null &&
        !Array.isArray(there) &&
        Object.entries(given).every(([key, value]) =>
          has(value, (there as Record<string, unknown>)[key]),
        )
      : JSON.stringify(given) === JSON.stringify(there)
  return has({ ...rest, metadata, spec }, node)
}

export function registerTools(mcp: McpServer, t: ToolContext): void {
  const { kube } = t
  /** Each tool, recorded as it's called: what it was asked, and how it came out. */
  const server = {
    registerTool: ((
      name: string,
      config: {
        title: string
        inputSchema?: unknown
        annotations?: { readOnlyHint?: boolean }
      },
      handler: (...args: unknown[]) => Promise<CallToolResult> | CallToolResult,
    ) =>
      mcp.registerTool(
        name,
        config as never,
        (async (...args: unknown[]) => {
          const input = (config.inputSchema ? args[0] : {}) as Record<string, unknown>
          // About a Secret (by its kind, or a manifest of one): what failed isn't kept as the
          // cluster said it (it can quote the Secret's values). Lumovi's own refusals are.
          const secret =
            /secret/i.test(String(input.kind)) ||
            /\bkind["']?\s*:\s*["']?Secret\b/.test(String(input.manifest))
          const record = (outcome: AuditOutcome, said?: string, waiting = false) => {
            const error =
              said && secret && outcome === 'failure'
                ? 'It failed. What the cluster said of the Secret isn’t kept: it can quote its values.'
                : said
            const { cluster, kind, name: object, pod, namespace } = input
            const target =
              typeof object === 'string'
                ? { kind: String(kind), name: object }
                : typeof pod === 'string'
                  ? { kind: 'Pod', name: pod }
                  : undefined
            t.audit.record({
              action: 'assistant.tool',
              outcome,
              ...(typeof cluster === 'string' ? { cluster } : {}),
              ...(target
                ? { target: { ...target, ...(typeof namespace === 'string' ? { namespace } : {}) } }
                : {}),
              summary: `${config.title}${target ? `: ${target.kind} ${target.name}` : ''}`,
              details: {
                tool: name,
                // One that changes: refused, it's kept however little the log records.
                ...(config.annotations?.readOnlyHint === false ? { changing: true } : {}),
                // Asked, and not answered yet: what becomes of it is its own event.
                ...(waiting ? { waiting: true } : {}),
                ...argumentsOf(input),
              },
              ...(error ? { error } : {}),
            })
          }
          try {
            const result = within(await handler(...args))
            const said = result.isError ? String((result.content[0] as { text?: string }).text) : ''
            record(
              result.isError
                ? refusals.has(result)
                  ? 'refused'
                  : cancellations.has(result)
                    ? 'cancelled'
                    : 'failure'
                : 'success',
              said,
              waitings.has(result),
            )
            return result
          } catch (error) {
            const refusal = error instanceof Refusal
            const code = error instanceof ClusterError ? error.code : undefined
            record(
              refusal || (code !== undefined && isRefusal(code)) ? 'refused' : 'failure',
              refusal && error.why ? `${error.message} (${error.why})` : (error as Error).message,
            )
            throw error
          }
        }) as never,
      )) as McpServer['registerTool'],
  }
  const labels = new NamespaceLabels(kube)

  /** What it may do anywhere: the person's AI permissions, under their access on a server. */
  const decideAll = (): ((target: AiTarget) => AiDecision) => {
    const ai = decider(t.policy())
    const access = t.access?.()
    return access
      ? (target) =>
          cappedByAccess(
            ai(target),
            access.decide(target),
            !target.namespace && access.somewhere(target.cluster),
          )
      : ai
  }

  const clusterOf = (context: string) => ({
    name: context,
    labels: kube.contexts().contexts.find((c) => c.name === context)?.labels,
  })

  /** The kubeconfig's contexts, but those the person's AI permissions hide. */
  const visibleContexts = () => {
    const decide = decideAll()
    return kube
      .contexts()
      .contexts.filter((c) => decide({ cluster: c }).visibility.value !== 'hidden')
  }

  /** Checks that `context` is one of the kubeconfig's, for a useful error when it isn't. */
  const knownCluster = (context: string) => {
    const names = visibleContexts().map((c) => c.name)
    if (!names.includes(context)) {
      const message = `There is no cluster called “${context}”. These are: ${names.join(', ')}.`
      const hidden = kube.contexts().contexts.some((c) => c.name === context)
      if (hidden) throw new Refusal(message, 'the person’s AI permissions hide the cluster')
      throw new Error(message)
    }
  }

  /** What it may do with a cluster's own objects, or in one of its namespaces. */
  const access = async (context: string, namespace?: string): Promise<AiDecision> =>
    decideAll()({
      cluster: clusterOf(context),
      ...(namespace === undefined
        ? {}
        : { namespace: { name: namespace, labels: await labels.of(context, namespace) } }),
    })

  /** What it may do in each of many namespaces (a list's), each decided once. */
  const accessIn = (context: string) => {
    const decide = decideAll()
    const decided = new Map<string, Promise<AiDecision>>()
    return (namespace: string) => {
      let decision = decided.get(namespace)
      if (!decision) {
        decision = labels
          .of(context, namespace)
          .then((found) =>
            decide({ cluster: clusterOf(context), namespace: { name: namespace, labels: found } }),
          )
        decided.set(namespace, decision)
      }
      return decision
    }
  }

  /**
   * What it may do in a namespace (a Namespace object's own, for one): a hidden one is as
   * good as gone, and what's asked for isn't there (`missing` says so, as the API would).
   */
  const inNamespace = async (context: string, namespace: string, missing: string) => {
    const decision = await access(context, namespace)
    if (decision.visibility.value === 'hidden') {
      throw new Refusal(missing, `${namespace} is hidden: ${because(decision.visibility.from)}`)
    }
    return decision
  }

  /** The namespace an object's rules look at: its own, or a Namespace's name. */
  const scopeOf = (definition: ResourceDefinition, name: string, namespace?: string) =>
    definition.kind === 'Namespace' ? name : namespace

  /** A kind as kubectl takes it (Deployment, deploy, deployments, certificates.cert-manager.io…). */
  const resolveKind = async (context: string, given: string): Promise<ResourceDefinition> => {
    knownCluster(context)
    const wanted = given.trim().toLowerCase()
    const definitions = data(await kube.resources(context))
    const names = (d: ResourceDefinition) => [
      d.kind.toLowerCase(),
      d.apiKind.toLowerCase(),
      d.plural,
      d.group ? `${d.plural}.${d.group}` : d.plural,
      ...(d.shortNames ?? SHORT_NAMES[d.kind] ?? []),
    ]
    // Built-in kinds first: "Event" is the core one, not events.k8s.io's.
    const found = [...definitions]
      .sort((a, b) => Number(isBuiltinKind(b.kind)) - Number(isBuiltinKind(a.kind)))
      .find((d) => names(d).includes(wanted))
    if (!found) {
      throw new Error(`${context} has no kind “${given}”. list_kinds lists the ones it has.`)
    }
    return found
  }

  const namespaceFor = (definition: ResourceDefinition, namespace: string | undefined) => {
    if (definition.namespaced && !namespace) {
      throw new Error(`${definition.label} are namespaced: say which namespace.`)
    }
    return definition.namespaced ? namespace : undefined
  }

  /** A container's logs went to the assistant: who read which, a while at a time. */
  const logsRead = (
    cluster: string,
    namespace: string,
    pod: string,
    container: string | undefined,
    tailLines: number,
    previous: boolean,
  ) =>
    t.audit.read(`logs:${cluster}/${namespace}/${pod}/${container ?? ''}/${previous}`, {
      action: 'logs.read',
      outcome: 'success',
      cluster,
      target: { kind: 'Pod', name: pod, namespace },
      summary: `Read the logs of Pod ${pod}${container ? ` (${container})` : ''}${previous ? ', from before it restarted' : ''}`,
      command: kubectl(
        cluster,
        namespace,
        'logs',
        pod,
        ...(container ? ['-c', container] : []),
        `--tail=${tailLines}`,
        ...(previous ? ['--previous'] : []),
      ),
      details: { tailLines, previous },
    })

  // ——— Reading ———

  server.registerTool(
    'list_clusters',
    {
      title: 'List clusters',
      description:
        'The clusters Lumovi can show (the kubeconfig’s contexts), which is the current one, each one’s default namespace, and what assistants may do there, as the person’s AI permissions say: whether changes are asked about (ask), made without asking (allow) or refused (never; a read-only cluster takes none); whether Secrets show their values, only their keys, or are hidden; which env values are hidden (sensitive ones, or all); whether logs may be read; and the rules that say otherwise in some of its namespaces (where several apply, the strictest wins). And whether each answered just now, so one that’s down can be left alone.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const { currentContext, error } = kube.contexts()
      if (error) return failed(`Lumovi can’t read the kubeconfig: ${error}`)
      const policy = t.policy()
      const shown = visibleContexts()
      // Each asked at once, for its version, and waited for so long at most. Not one that signs
      // in through a credential plugin: that can open a browser or ask in a terminal, and a
      // question about every cluster never starts one.
      const answers = await Promise.all(
        shown.map((c) => {
          const plugin = kube.credentialPlugin(c.name)
          if (plugin) {
            return `not asked: it needs sign-in through a credential plugin (${plugin}), which a check of every cluster doesn’t start`
          }
          return Promise.race([
            kube
              .version(c.name)
              .then((v) =>
                v.ok
                  ? `yes, in ${v.data.latencyMs} ms (Kubernetes ${v.data.gitVersion})`
                  : `no: ${v.error.message}`,
              ),
            new Promise<string>((done) =>
              setTimeout(
                () => done(`no answer within ${ANSWER_WITHIN_MS / 1000} s`),
                ANSWER_WITHIN_MS,
              ).unref(),
            ),
          ])
        }),
      )
      return text(
        yaml({
          ...(shown.some((c) => c.name === currentContext) ? { current: currentContext } : {}),
          clusters: shown.map((c, i) => ({
            ...clusterForAssistant(policy, c, Boolean(kube.isReadOnly(c.name))),
            answers: answers[i],
            ...(t.access
              ? {
                  access:
                    'Lumovi’s admins decide what the person may do here, namespace by namespace, and the assistant never does more: a tool refuses what they don’t allow, and says why.',
                }
              : {}),
          })),
        }),
      )
    },
  )

  server.registerTool(
    'list_kinds',
    {
      title: 'List kinds',
      description:
        'The kinds a cluster serves, custom resources’ too: their names as the other tools take them, API versions, and whether they’re namespaced.',
      inputSchema: { cluster },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ cluster }) => {
      knownCluster(cluster)
      const definitions = data(await kube.resources(cluster))
      return text(
        yaml(
          definitions.map((d) => ({
            kind: d.kind,
            apiVersion: d.group ? `${d.group}/${d.version}` : d.version,
            namespaced: d.namespaced,
            ...(d.shortNames?.length ? { shortNames: d.shortNames } : {}),
          })),
        ),
      )
    },
  )

  server.registerTool(
    'list_resources',
    {
      title: 'List resources',
      description:
        'Objects of a kind, in a namespace or all of them: each one’s name, health (with Lumovi’s reason when it isn’t healthy), age, and what its kind’s table shows (a pod’s readiness, restarts and node; a workload’s ready replicas and images…).',
      inputSchema: {
        cluster,
        kind,
        namespace: z
          .string()
          .optional()
          .describe('Only this namespace’s; every namespace’s unless given.'),
        labelSelector: z.string().optional().describe('As kubectl’s -l takes it: app=web,tier!=db'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_ITEMS)
          .optional()
          .describe(`At most this many (100 unless given, ${MAX_ITEMS} at most).`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ cluster, kind, namespace, labelSelector, limit = 100 }) => {
      const definition = await resolveKind(cluster, kind)
      const listed = definition.namespaced ? namespace : undefined
      const isSecret = definition.kind === 'Secret'
      if (listed !== undefined) {
        const decision = await access(cluster, listed)
        // As good as gone: nothing is in it.
        if (decision.visibility.value === 'hidden') {
          return text(yaml({ kind: definition.kind, total: 0, items: [] }))
        }
        if (isSecret && decision.secrets.value === 'hidden') {
          return refused(secretsHidden(listed, decision))
        }
      }
      const list = data(
        await kube.list({
          context: cluster,
          kind: definition.kind,
          namespace: listed,
          labelSelector,
        }),
      )
      const decide = accessIn(cluster)
      const items: KubeObject[] = []
      let secretsNotShown = 0
      for (const item of list.items) {
        const scope = scopeOf(definition, item.metadata.name, item.metadata.namespace)
        if (scope !== undefined) {
          const decision = await decide(scope)
          if (decision.visibility.value === 'hidden') continue
          if (isSecret && decision.secrets.value === 'hidden') {
            secretsNotShown++
            continue
          }
        }
        items.push(item)
      }
      const now = Date.now()
      return text(
        yaml({
          kind: definition.kind,
          total: items.length,
          ...(items.length > limit ? { shown: limit } : {}),
          ...(secretsNotShown
            ? {
                notShown: `${secretsNotShown} more, in namespaces whose Secrets the person’s AI permissions hide`,
              }
            : {}),
          items: items.slice(0, limit).map((o) => row(definition.kind, o, now)),
        }),
      )
    },
  )

  server.registerTool(
    'get_resource',
    {
      title: 'Get a resource',
      description:
        'One object as YAML, with its health first: without its managed fields and the last applied configuration, and with any annotation too long to read at a glance left out (said so). Or only the fields asked for. Never more than an answer holds: past it, cut, and said so. A Secret’s values are shown only where the person’s AI permissions allow it (only its keys elsewhere), and env values they hide read “(hidden by Lumovi)”.',
      inputSchema: {
        cluster,
        kind,
        name: z.string().min(1),
        namespace: z.string().optional().describe('Its namespace, for namespaced kinds.'),
        fields: z
          .array(z.string().min(1).max(200))
          .min(1)
          .max(20)
          .optional()
          .describe(
            'Only these, as dotted paths: status, spec.replicas, spec.template.spec.containers.image (a list on the way is followed into each item). Its kind, name and namespace come with them.',
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ cluster, kind, name, namespace, fields }) => {
      const definition = await resolveKind(cluster, kind)
      const where = namespaceFor(definition, namespace)
      const scope = scopeOf(definition, name, where)
      const decision =
        scope === undefined
          ? await access(cluster)
          : await inNamespace(cluster, scope, `${definition.plural} "${name}" not found`)
      if (definition.kind === 'Secret' && decision.secrets.value === 'hidden') {
        return refused(secretsHidden(where!, decision))
      }
      const object = data(
        await kube.get({ context: cluster, kind: definition.kind, name, namespace: where }),
      )
      const status = statusOf(definition.kind, object)
      const shown = readable(object, {
        secrets: decision.secrets.value === 'values' ? 'values' : 'keys',
        env: decision.env.value,
      })
      // Its values went to the assistant: who read which, a while at a time.
      if (definition.kind === 'Secret' && decision.secrets.value === 'values') {
        t.audit.read(`secret:${cluster}/${where}/${name}`, {
          action: 'secret.read',
          outcome: 'success',
          cluster,
          target: { kind: 'Secret', name, namespace: where, uid: object.metadata.uid },
          summary: `Read Secret ${name}’s values`,
          details: { keys: Object.keys(Object((object as KubeObject & { data?: object }).data)) },
        })
      }
      const answer = `${status ? `# Health: ${describeStatus(status)}\n` : ''}${yaml(
        fields ? fieldsOf(shown, fields) : withoutLongAnnotations(shown),
      )}`
      return text(
        answer.length <= ANSWER_CHARS
          ? answer
          : `${answer.slice(0, ANSWER_CHARS)}\n# … ${answer.length - ANSWER_CHARS} more characters left out: ask for fields to have a part of it.`,
      )
    },
  )

  server.registerTool(
    'get_events',
    {
      title: 'Get events',
      description:
        'What Kubernetes reported, the latest first: about one object, or a namespace’s, or the whole cluster’s. Each says when it was last seen, and when it began where it happened more than once; a pod’s back-off says how often the pod has restarted; and a warning whose trouble a later event says is over (scheduled, pulled, ready again) says so.',
      inputSchema: {
        cluster,
        namespace: z.string().optional(),
        kind: kind.optional().describe('With name: only events about this object.'),
        name: z.string().optional(),
        warningsOnly: z.boolean().optional().describe('Only warnings.'),
        limit: z.number().int().min(1).max(MAX_ITEMS).optional().describe('50 unless given.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ cluster, namespace, kind, name, warningsOnly, limit = 50 }) => {
      knownCluster(cluster)
      // A hidden namespace has none: it isn't there.
      if (namespace && (await access(cluster, namespace)).visibility.value === 'hidden') {
        return text('No events.')
      }
      const about = kind && name ? await resolveKind(cluster, kind) : undefined
      const fields = [
        ...(about ? [`involvedObject.kind=${about.apiKind}`, `involvedObject.name=${name}`] : []),
        ...(warningsOnly ? ['type=Warning'] : []),
      ]
      const listed = data(
        await kube.list({
          context: cluster,
          kind: 'Event',
          namespace,
          fieldSelector: fields.length ? fields.join(',') : undefined,
        }),
      ).items
      const decide = accessIn(cluster)
      const events: KubeObject[] = []
      for (const event of listed) {
        const { kind: about, name: called, namespace: theirs } = involved(event)
        const scopes = [
          event.metadata.namespace,
          theirs,
          about === 'Namespace' ? called : undefined,
        ]
        let hidden = false
        for (const scope of new Set(scopes.filter((s): s is string => Boolean(s)))) {
          if ((await decide(scope)).visibility.value === 'hidden') hidden = true
        }
        if (!hidden) events.push(event)
      }
      const seen = (e: KubeObject) => Date.parse(lastSeen(e))
      const now = Date.now()
      const latest = [...events].sort((a, b) => seen(b) - seen(a)).slice(0, limit)
      if (latest.length === 0) return text('No events.')
      const ago = (event: KubeObject, when: (e: KubeObject) => string) =>
        `${age(when(event), now)} ago`
      // A pod's back-offs beside its restarts: each pod read once, so many at most.
      const backingOff = [
        ...new Set(
          latest
            .filter((e) => e.reason === 'BackOff' && involved(e).kind === 'Pod')
            .map((e) => `${involved(e).namespace}/${involved(e).name}`),
        ),
      ].slice(0, 20)
      const restarts = new Map(
        await Promise.all(
          backingOff.map(async (key) => {
            const [ns, pod] = key.split('/') as [string, string]
            const got = await kube.get({ context: cluster, kind: 'Pod', namespace: ns, name: pod })
            const count = got.ok
              ? (got.data.status?.containerStatuses ?? []).reduce(
                  (sum: number, c: { restartCount?: number }) => sum + (c.restartCount ?? 0),
                  0,
                )
              : undefined
            return [key, count] as const
          }),
        ),
      )
      return text(
        yaml(
          latest.map((e) => {
            const resolved = resolvedBy(e, events, seen)
            const podRestarts = restarts.get(`${involved(e).namespace}/${involved(e).name}`)
            return {
              last: ago(e, lastSeen),
              ...(eventCount(e) > 1 ? { first: ago(e, firstSeen) } : {}),
              type: e.type,
              reason: e.reason,
              object: `${involved(e).kind}/${involved(e).name}`,
              ...(involved(e).namespace ? { namespace: involved(e).namespace } : {}),
              message: e.message,
              ...(eventCount(e) > 1 ? { count: eventCount(e) } : {}),
              ...(e.reason === 'BackOff' && podRestarts !== undefined ? { podRestarts } : {}),
              ...(resolved ? { resolved: `${resolved.reason} ${ago(resolved, lastSeen)}` } : {}),
            }
          }),
        ),
      )
    },
  )

  server.registerTool(
    'get_logs',
    {
      title: 'Get logs',
      description:
        'A pod’s container’s latest log lines, as kubectl logs shows them; its run before the last restart with previous (what a crash-looping container said before it died). Only the lines with a text in them (match), or of a level and above (level, where the log says levels). Never more than an answer holds: where the lines would be more, their first and last, with how many were left out between and the from that asks for them. Only where the person’s AI permissions let assistants read logs.',
      inputSchema: {
        cluster,
        namespace: z.string().min(1),
        pod: z.string().min(1),
        container: z.string().optional().describe('Needed when the pod has several.'),
        tailLines: z
          .number()
          .int()
          .min(1)
          .max(MAX_LOG_LINES)
          .optional()
          .describe(`The last so many lines: 200 unless given, ${MAX_LOG_LINES} at most.`),
        previous: z.boolean().optional(),
        sinceSeconds: z.number().int().min(1).optional().describe('Only lines this recent.'),
        match: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Only the lines with this text in them, in any case.'),
        level: z
          .enum(LEVELS)
          .optional()
          .describe(
            'Only lines of this level and above, as the log says it (a JSON or logfmt level or severity, or a word at a line’s start); a line that says none goes with the one before it, as a stack’s lines do.',
          ),
        from: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            'Its lines from this one on: an answer that left lines out says which to ask for.',
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({
      cluster,
      namespace,
      pod,
      container,
      tailLines = 200,
      previous,
      sinceSeconds,
      match,
      level,
      from,
    }) => {
      knownCluster(cluster)
      const decision = await inNamespace(cluster, namespace, `pods "${pod}" not found`)
      if (decision.logs.value === 'off') {
        return refused(
          `Lumovi doesn’t let AI assistants read logs in ${namespace}: ${because(decision.logs.from)}.`,
        )
      }
      const logs = data(
        await kube.podLogs({
          context: cluster,
          namespace,
          pod,
          container,
          tailLines,
          previous,
          sinceSeconds,
          limitBytes: MAX_LOG_BYTES,
        }),
      )
      logsRead(cluster, namespace, pod, container, tailLines, previous === true)
      if (!logs) return text('(No log lines.)')
      const lines = linesOf(logs, { match, level })
      if (lines.length === 0) {
        const read = linesOf(logs).length
        return text(
          `(None of its last ${read} lines ${[match ? `has “${match}” in it` : '', level ? `is ${level} or above` : ''].filter(Boolean).join(' and ')}.)`,
        )
      }
      return text(fitted(lines, ANSWER_CHARS, from))
    },
  )

  server.registerTool(
    'get_rollout_history',
    {
      title: 'Get rollout history',
      description:
        'A Deployment’s, StatefulSet’s or DaemonSet’s rollouts, the newest first: when each was made and why (its change cause), which one runs now, and each container’s image with the digest its pods pulled (where a pod of it is left: an old one’s digests went with its pods). What changed, and when, if something broke after a rollout.',
      inputSchema: {
        cluster,
        kind: kind.describe('Deployment, StatefulSet or DaemonSet.'),
        namespace: z.string().min(1),
        name: z.string().min(1),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('The newest so many: 10 unless given.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ cluster, kind, namespace, name, limit = 10 }) => {
      const definition = await resolveKind(cluster, kind)
      if (!ROLLOUT_KINDS.includes(definition.kind as RolloutKind)) {
        return failed(
          `${definition.label} keep no rollout history: Deployments, StatefulSets and DaemonSets do.`,
        )
      }
      await inNamespace(cluster, namespace, `${definition.plural} "${name}" not found`)
      const revisions = data(
        await kube.history({
          context: cluster,
          kind: definition.kind as RolloutKind,
          namespace,
          name,
        }),
      )
      const shown = revisions.slice(0, limit)
      // Its own pods, to say what each rollout's images resolved to: those its selector picks
      // (each revision then takes those its hash labels). Where they can't be listed, the
      // rollouts are still said, without digests.
      const workload = data(
        await kube.get({ context: cluster, kind: definition.kind, namespace, name }),
      )
      const selector = Object.entries(
        (workload.spec?.selector?.matchLabels ?? {}) as Record<string, string>,
      )
        .map(([key, value]) => `${key}=${value}`)
        .join(',')
      const listed = shown.length
        ? await kube.list({
            context: cluster,
            kind: 'Pod',
            namespace,
            labelSelector: selector || undefined,
          })
        : undefined
      const pods = listed?.ok ? listed.data.items : undefined
      return text(
        yaml({
          object: `${definition.kind}/${name}`,
          namespace,
          ...(revisions.length ? {} : { rollouts: 'none kept' }),
          ...(revisions.length > limit
            ? { older: `${revisions.length - limit} older, left out: ask with a larger limit.` }
            : {}),
          ...(listed && !listed.ok
            ? { digestsUnknown: `its pods can’t be listed: ${listed.error.message}` }
            : {}),
          ...(shown.length ? { rollouts: rollouts(shown, pods, Date.now()) } : {}),
        }),
      )
    },
  )

  server.registerTool(
    'find_in_clusters',
    {
      title: 'Find in every cluster',
      description: `Where something is, in every cluster at once: objects whose name has a text in it, or with labels, or in a namespace. Namespaces, Deployments, StatefulSets, DaemonSets, CronJobs and Services, or one kind. Each cluster is given ${FIND_WITHIN_MS / 1000} seconds and says if it didn’t answer; one that signs in through a credential plugin isn’t asked, as with list_clusters.`,
      inputSchema: {
        match: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Objects whose name has this text in it, in any case.'),
        labelSelector: z.string().optional().describe('As kubectl’s -l takes it: app=web,tier!=db'),
        namespace: z
          .string()
          .optional()
          .describe('Only in this namespace, in each cluster that has it.'),
        kind: kind
          .optional()
          .describe(
            'Only this kind, in each cluster that serves it (a custom resource’s too); else namespaces, Deployments, StatefulSets, DaemonSets, CronJobs and Services.',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_FOUND)
          .optional()
          .describe(`At most this many in each cluster: 20 unless given, ${MAX_FOUND} at most.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ match, labelSelector, namespace, kind, limit = 20 }) => {
      if (!match && !labelSelector && !namespace) {
        return failed(
          'Say what to find: a text in a name (match), a labelSelector, or a namespace.',
        )
      }
      const { error } = kube.contexts()
      if (error) return failed(`Lumovi can’t read the kubeconfig: ${error}`)
      const wanted = match?.toLowerCase()
      const now = Date.now()
      /** What a cluster has of it, and the kinds it couldn't list. */
      const findIn = async (context: string) => {
        const definitions = kind
          ? [await resolveKind(context, kind)]
          : FOUND_KINDS.map((k) => ({ kind: k, namespaced: k !== 'Namespace' }))
        const decide = accessIn(context)
        // (A namespace asked for is found as itself; nothing else outside one is in it.)
        const looked = definitions.filter(
          (d) => !namespace || d.namespaced || d.kind === 'Namespace',
        )
        const lists = await Promise.all(
          looked.map((d) =>
            kube.list({
              context,
              kind: d.kind,
              namespace: d.namespaced ? namespace : undefined,
              labelSelector,
            }),
          ),
        )
        const found: Record<string, unknown>[] = []
        const notListed: { kind: string; why: string }[] = []
        for (const [i, d] of looked.entries()) {
          const list = lists[i]!
          if (!list.ok) {
            notListed.push({ kind: d.kind, why: list.error.message })
            continue
          }
          for (const item of list.data.items) {
            // (One past the limit says there are more: the rest aren't looked at.)
            if (found.length > limit) break
            const { name, namespace: theirs } = item.metadata
            if (wanted && !name.toLowerCase().includes(wanted)) continue
            if (namespace && d.kind === 'Namespace' && name !== namespace) continue
            const scope = d.kind === 'Namespace' ? name : theirs
            if (scope !== undefined) {
              const decision = await decide(scope)
              if (decision.visibility.value === 'hidden') continue
              if (d.kind === 'Secret' && decision.secrets.value === 'hidden') continue
            }
            const status = statusOf(d.kind, item)
            found.push({
              kind: d.kind,
              name,
              ...(theirs ? { namespace: theirs } : {}),
              ...(status ? { health: describeStatus(status) } : {}),
              age: age(item.metadata.creationTimestamp!, now),
            })
          }
        }
        // Where every kind failed alike (the cluster is down, say), it's said once.
        const whys = new Set(notListed.map((n) => n.why))
        if (notListed.length === looked.length && whys.size === 1) throw new Error([...whys][0])
        const said = notListed.map((n) => `${n.kind}: ${n.why}`)
        if (notListed.length === looked.length) throw new Error(said.join('; '))
        return { found, notListed: said }
      }
      const shown = visibleContexts()
      const asked = await Promise.all(
        shown.map((c) => {
          const plugin = kube.credentialPlugin(c.name)
          if (plugin) {
            return {
              notAsked: `it needs sign-in through a credential plugin (${plugin}), which a look in every cluster doesn’t start`,
            }
          }
          return Promise.race([
            findIn(c.name).catch((e: Error) => ({ couldNotLook: e.message })),
            new Promise<{ couldNotLook: string }>((done) =>
              setTimeout(
                () => done({ couldNotLook: `no answer within ${FIND_WITHIN_MS / 1000} s` }),
                FIND_WITHIN_MS,
              ).unref(),
            ),
          ])
        }),
      )
      const found: Record<string, unknown>[] = []
      const nothingIn: string[] = []
      const notAsked: Record<string, string>[] = []
      const couldNotLook: Record<string, string>[] = []
      asked.forEach((answer, i) => {
        const context = shown[i]!.name
        if ('notAsked' in answer) notAsked.push({ cluster: context, why: answer.notAsked })
        else if ('couldNotLook' in answer)
          couldNotLook.push({ cluster: context, why: answer.couldNotLook })
        else if (!answer.found.length && !answer.notListed.length) nothingIn.push(context)
        else {
          found.push({
            cluster: context,
            ...(answer.found.length ? { items: answer.found.slice(0, limit) } : {}),
            ...(answer.found.length > limit
              ? {
                  more: `More than ${limit} here: ask for less, or a larger limit.`,
                }
              : {}),
            ...(answer.notListed.length ? { couldNotList: answer.notListed } : {}),
          })
        }
      })
      return text(
        yaml({
          ...(found.length ? { found } : {}),
          ...(nothingIn.length ? { nothingIn } : {}),
          ...(notAsked.length ? { notAsked } : {}),
          ...(couldNotLook.length ? { couldNotLook } : {}),
        }),
      )
    },
  )

  server.registerTool(
    'find_problems',
    {
      title: 'Find problems',
      description:
        'What’s wrong in a cluster, or one namespace, in one call: nodes, pods, workloads, jobs and volume claims whose health is a warning or critical, with Lumovi’s reasons; for a failing pod, how each failing container’s last run ended and its last error lines; the last hour’s warning events, the most frequent first; and workloads that keep data in volume claims while their image’s tag can move (latest, none, or a major version alone) and is pulled at every start. The place to start when asked what’s wrong.',
      inputSchema: { cluster, namespace: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ cluster, namespace }) => {
      knownCluster(cluster)
      const where = namespace ? `${namespace} in ${cluster}` : cluster
      const hidden = namespace && (await access(cluster, namespace)).visibility.value === 'hidden'
      const found = hidden
        ? ({ problems: [], warnings: [], risky: [], unchecked: [], more: 0 } satisfies Problems)
        : await findProblems(kube, cluster, namespace, Date.now())
      // Nothing in a namespace that's hidden: it isn't there.
      const decide = accessIn(cluster)
      const shown = async (records: Record<string, unknown>[]) => {
        const kept: Record<string, unknown>[] = []
        for (const record of records) {
          const object = String(record.object)
          const scope = object.startsWith('Namespace/')
            ? object.slice('Namespace/'.length)
            : (record.namespace as string | undefined)
          if (scope === undefined || (await decide(scope)).visibility.value !== 'hidden') {
            kept.push(record)
          }
        }
        return kept
      }
      found.problems = await shown(found.problems)
      found.warnings = await shown(found.warnings)
      found.risky = await shown(found.risky)
      // The worst first, so many: past them, how many more.
      found.more = Math.max(0, found.problems.length - MAX_PROBLEMS)
      found.problems = found.problems.slice(0, MAX_PROBLEMS)
      const moreRisky = Math.max(0, found.risky.length - MAX_RISKY)
      found.risky = found.risky.slice(0, MAX_RISKY)
      // Why a container fails, in its own words: the last error lines of its run before its last
      // restart, for the first so many, where the person's AI permissions let assistants read
      // logs. Each read is in the audit history, as get_logs's are.
      let lastRuns = 0
      let notRead = 0
      for (const problem of found.problems) {
        const containers = problem.containers as Failing[] | undefined
        if (!containers) continue
        const namespace = String(problem.namespace)
        const pod = String(problem.object).slice('Pod/'.length)
        const logs = (await decide(namespace)).logs
        for (const failing of containers) {
          // (A container that never ran has no run to read: an image that can't be pulled, say.)
          if (failing.restarts === 0 && !failing.lastRun) continue
          if (logs.value === 'off') {
            failing.lastLinesNot = `Lumovi doesn’t let AI assistants read logs in ${namespace}: ${because(logs.from)}.`
            continue
          }
          if (lastRuns >= MAX_LAST_RUNS) {
            notRead++
            continue
          }
          lastRuns++
          const previous = failing.restarts > 0
          const read = await kube.podLogs({
            context: cluster,
            namespace,
            pod,
            container: failing.container,
            previous,
            tailLines: 200,
            limitBytes: 64 * 1024,
          })
          if (!read.ok) {
            failing.lastLinesNot = `Its last run’s logs couldn’t be read: ${read.error.message}`
            continue
          }
          failing.lastLines = errorLines(read.data)
          logsRead(cluster, namespace, pod, failing.container, 200, previous)
        }
      }
      if (
        !found.problems.length &&
        !found.warnings.length &&
        !found.risky.length &&
        !found.unchecked.length
      ) {
        return text(
          `Nothing is wrong in ${where}: no unhealthy objects, no warnings in the last hour, and no risky config.`,
        )
      }
      return text(
        yaml({
          ...(found.problems.length ? { problems: found.problems } : {}),
          ...(found.more
            ? {
                moreProblems: `${found.more} more, less severe, left out: list_resources finds them by kind.`,
              }
            : {}),
          ...(notRead
            ? {
                lastLinesNotRead: `${notRead} more failing containers’ last lines aren’t read here: get_logs with previous reads them.`,
              }
            : {}),
          ...(found.warnings.length ? { warningsInTheLastHour: found.warnings } : {}),
          ...(found.risky.length ? { riskyConfig: found.risky } : {}),
          ...(moreRisky ? { moreRiskyConfig: `${moreRisky} more workloads like these.` } : {}),
          ...(found.unchecked.length ? { couldNotCheck: found.unchecked } : {}),
        }),
      )
    },
  )

  // ——— Changing ———

  interface Change {
    /** What it may do where the change is. */
    access: AiDecision
    context: string
    action: ChangeProposal['action']
    target: ChangeProposal['target']
    title: string
    done: string
    reason: string
    command: string
    manifest?: string
    /** Who owns the fields it takes over, in the API server's words. */
    takesOver?: string
    before: KubeObject | null
    /** The object as it is now (as `before` was read), for a change that's approved later. */
    reread?: () => Promise<KubeObject | null>
    request: ChangeRequest
  }

  /** What an assistant hears while the person hasn't answered yet. */
  const stillWaiting = (id: string) => {
    const result = text(
      `Still waiting for the person’s answer in Lumovi${t.appUrl ? ` (${t.appUrl})` : ''}: nothing has changed yet. Tell them to look at Lumovi, and call wait_for_change with id “${id}” to keep waiting for it.`,
    )
    waitings.add(result)
    return result
  }

  /** Waits for what becomes of change `id`, a while at most, saying so meanwhile where asked. */
  const waitFor = async (id: string, extra: Extra): Promise<CallToolResult> => {
    const token = extra._meta?.progressToken
    let ticks = 0
    const progress =
      token === undefined
        ? undefined
        : setInterval(
            () =>
              void extra.sendNotification({
                method: 'notifications/progress',
                params: {
                  progressToken: token,
                  progress: ++ticks,
                  message: 'Waiting for the person to approve it in Lumovi',
                },
              }),
            WAIT_SLICE_MS / 5,
          )
    const result = await t.approvals.wait(id, extra.signal)
    clearInterval(progress)
    if (result === undefined) {
      return failed(
        `No change with id “${id}” is waiting: it was answered a while ago, or never asked for.`,
      )
    }
    return result === 'waiting' ? stillWaiting(id) : result
  }

  /**
   * Tries `c`, and asks the person, unless the cluster lets its assistants
   * change it (deletions and changes that take fields over from others ask
   * even then); makes it once approved.
   */
  const propose = async (c: Change, extra: Extra): Promise<CallToolResult> => {
    const policy = c.access.changes.value
    // Where: its namespace (a Namespace's own), or the cluster.
    const scope = c.target.kind === 'Namespace' ? c.target.name : c.target.namespace
    const place = scope ? `${scope} in ${c.context}` : c.context
    /** What became of it, in the audit log: as asked, and answered (when it was). */
    let waited = 0
    const audit = (
      outcome: AuditOutcome,
      approval: AuditApproval['status'] | undefined,
      /** Lumovi's own words, or the cluster's error (about a Secret, not kept as it said it). */
      error?: string | KubeError,
      /** What it made: given once it's made (null, deleted). */
      made?: KubeObject | null,
    ) => {
      // Said as a change from the page is (the same request), with the assistant's command, and why.
      const described = describeChange(
        c.request,
        made === undefined
          ? { ok: false, error: { code: 'server', message: '' } }
          : { ok: true, data: made },
      )
      const uid = described.target!.uid ?? c.before?.metadata.uid
      t.audit.record({
        action: described.action,
        outcome,
        cluster: c.context,
        target: { ...described.target!, ...(uid ? { uid } : {}) },
        summary: described.summary,
        command: c.command,
        ...(approval
          ? {
              approval: {
                status: approval,
                ...(approval === 'approved' || approval === 'rejected' ? { by: t.audit.user } : {}),
                ...(approval === 'rejected' && typeof error === 'string' ? { note: error } : {}),
                ...(approval === 'unasked' ? {} : { waitedMs: waited }),
              },
            }
          : {}),
        details: {
          ...described.details,
          reason: c.reason,
          ...(c.takesOver ? { takesOver: c.takesOver } : {}),
        },
        ...(error && approval !== 'rejected'
          ? { error: typeof error === 'string' ? error : errorAbout(c.request.kind, error) }
          : {}),
      })
    }
    if (policy === 'never') {
      const message = `Lumovi doesn’t let AI assistants change ${place}: ${because(c.access.changes.from)}. Nothing was changed.`
      audit('refused', undefined, message)
      return refused(message)
    }
    // The API server checks it, and the person's access, and says what it would come to.
    const dryRun = await kube.change({ ...c.request, dryRun: true })
    if (!dryRun.ok) {
      audit(outcomeOf(dryRun).outcome, undefined, dryRun.error)
      return failed(`${c.title} wouldn’t work: ${dryRun.error.message}`)
    }
    const proposal: ChangeProposal = {
      id: randomUUID(),
      client: t.client(),
      context: c.context,
      action: c.action,
      target: c.target,
      title: c.title,
      done: c.done,
      reason: c.reason,
      // (A Secret's values hidden, and where one changes, said so.)
      ...readableChange(c.before, c.action === 'delete' ? null : dryRun.data!),
      command: c.command,
      ...(c.manifest ? { manifest: c.manifest } : {}),
      ...(c.takesOver ? { takesOver: c.takesOver } : {}),
      expiresAt: Date.now() + APPROVAL_TIMEOUT_MS,
    }

    const shown = changesOf(c.before, dryRun.data!)
    /** Why it can't be made, the outcome told. */
    const fails = (error: string | KubeError, unasked: boolean, message: string) => {
      const said = typeof error === 'string' ? error : error.message
      t.outcome({ proposal, status: 'failed', error: said, ...(unasked ? { unasked } : {}) })
      audit('failure', unasked ? 'unasked' : 'approved', error)
      return failed(message)
    }
    const changedSince = (why: string) =>
      `${c.title} wasn’t made: ${c.target.name} changed after it was shown (${why}). Nothing was changed: ask again, to show it as it is now.`

    /** The change, made: what the person saw, or nothing if it has changed since. */
    const make = async (unasked: boolean): Promise<CallToolResult> => {
      // Approved a while after it was shown: the same change, or none (a deletion says which
      // object it's for).
      if (c.reread && !unasked) {
        // Gone since, say: what it would change isn't what was shown.
        const now = await c.reread().catch(() => null)
        const tried = await kube.change({ ...c.request, dryRun: true })
        if (!tried.ok) {
          return fails(tried.error, unasked, `${c.title} failed: ${tried.error.message}`)
        }
        if (changesOf(now, tried.data!) !== shown) {
          const why = 'what it would change is different now'
          return fails(why, unasked, changedSince(why))
        }
      }
      const made = await kube.change(c.request)
      if (!made.ok) {
        return fails(
          made.error,
          unasked,
          made.error.code === 'conflict'
            ? changedSince(made.error.message)
            : `${c.title} failed: ${made.error.message}`,
        )
      }
      t.outcome({ proposal, status: 'applied', ...(unasked ? { unasked } : {}) })
      audit('success', unasked ? 'unasked' : 'approved', undefined, made.data)
      return text(
        `${c.done}${unasked ? '' : ', approved in Lumovi'}. The kubectl command that does the same: ${c.command}`,
      )
    }

    // A workload that would read a Secret could show it in its logs: the person sees it first,
    // unless assistants may read Secrets' values there anyway.
    const readsHidden =
      c.access.secrets.value !== 'values' && addsSecretReads(c.before, dryRun.data!)
    if (policy === 'allow' && c.action !== 'delete' && !c.takesOver && !readsHidden) {
      return make(true)
    }
    extra.signal.throwIfAborted()
    // How long the person took: from when they're asked, to their answer.
    const asked = Date.now()
    t.approvals.ask(proposal, async (answer) => {
      waited = Date.now() - asked
      if ('withdrawn' in answer) {
        t.outcome({ proposal, status: 'withdrawn' })
        audit('cancelled', 'withdrawn', answer.withdrawn)
        return cancelled(`Withdrawn: ${answer.withdrawn} Nothing was changed.`)
      }
      if ('expired' in answer) {
        t.outcome({ proposal, status: 'expired' })
        audit('cancelled', 'expired', `Nobody answered within ${WAIT}.`)
        return cancelled(
          `Nobody approved it in Lumovi within ${WAIT}: nothing was changed. Ask the person to look at Lumovi, and try again.`,
        )
      }
      if (!answer.approved) {
        t.outcome({ proposal, status: 'rejected', ...(answer.note ? { error: answer.note } : {}) })
        audit('refused', 'rejected', answer.note)
        return refused(
          `The person rejected it in Lumovi${answer.note ? `, saying: “${answer.note}”` : ''}. Nothing was changed.`,
        )
      }
      return make(false)
    })
    return waitFor(proposal.id, extra)
  }

  /** The object as it is, or null when there's none (a manifest that creates it). */
  const current = async (context: string, k: ResourceKind, name: string, namespace?: string) => {
    const found = await kube.get({ context, kind: k, name, namespace })
    if (found.ok) return found.data
    if (found.error.code === 'not-found') return null
    throw new Error(found.error.message)
  }

  /**
   * What it may do where a change is, checked first: a hidden namespace isn't there, and
   * Secrets its rules hide can't be changed.
   */
  const changeAccess = async (
    context: string,
    definition: ResourceDefinition,
    name: string,
    namespace?: string,
    /** A Namespace's labels as the change would leave them: it's decided as it is, and as that. */
    labelled?: Record<string, string>,
  ) => {
    const scope = scopeOf(definition, name, namespace)
    const missing =
      definition.kind === 'Namespace'
        ? `${definition.plural} "${name}" not found`
        : `namespaces "${namespace}" not found`
    let decision =
      scope === undefined
        ? await clusterWide(context, definition, name)
        : await inNamespace(context, scope, missing)
    if (labelled) {
      const now = await labels.of(context, name)
      const after = decideAll()({
        cluster: clusterOf(context),
        namespace: { name, labels: { ...now, ...labelled } },
      })
      if (after.visibility.value === 'hidden') {
        throw new Refusal(missing, `${name} would be hidden: ${because(after.visibility.from)}`)
      }
      decision = stricter(decision, after)
    }
    if (definition.kind === 'Secret' && decision.secrets.value === 'hidden') {
      throw new Refusal(secretsHidden(namespace!, decision))
    }
    return decision
  }

  /**
   * What it may do with a cluster's own object (a node, a custom resource
   * definition, a cluster role, a webhook, a persistent volume…): a change to
   * one can reach into every namespace, so it's decided as the strictest of
   * the cluster's and every namespace's. Where a namespace is hidden, refused,
   * or hides its Secrets, it isn't made.
   */
  const clusterWide = async (context: string, definition: ResourceDefinition, name: string) => {
    const list = await kube.list({ context, kind: 'Namespace' })
    if (!list.ok) {
      throw new Error(`Lumovi can’t tell which namespaces that would reach: ${list.error.message}`)
    }
    const decide = accessIn(context)
    let decision = await access(context)
    for (const ns of list.data.items) decision = stricter(decision, await decide(ns.metadata.name))
    const why =
      decision.visibility.value === 'hidden'
        ? decision.visibility.from
        : decision.changes.value === 'never'
          ? decision.changes.from
          : decision.secrets.value === 'hidden'
            ? decision.secrets.from
            : undefined
    if (why) {
      throw new Refusal(
        `${definition.apiKind} ${name} is ${context}’s own: a change to it can reach every namespace, and assistants may not change all of them: ${because(why)}. Nothing was changed.`,
      )
    }
    return decision
  }

  /** The waiting, said in each change tool's description. */
  const waits = `The person approves it in Lumovi (unless their AI permissions let assistants change it without asking): the call waits for their answer up to a minute, then says it’s still waiting; then call wait_for_change, until they answer or ${WAIT} have passed.`

  server.registerTool(
    'apply_manifest',
    {
      title: 'Apply a manifest',
      description: `Creates an object, or changes one, from a manifest, as kubectl apply --server-side --force-conflicts does: the fields it has are set, the others left as they are. The person sees the diff it makes, and whose fields it takes over. ${waits} One object a call; its namespace in its metadata.`,
      inputSchema: {
        cluster,
        manifest: z.string().min(1).describe('One object, as YAML or JSON.'),
        reason,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ cluster, manifest, reason }, extra) => {
      knownCluster(cluster)
      // Its errors say where, not what's there: what's there may be a Secret's value.
      const lines = new LineCounter()
      const documents = parseAllDocuments(manifest, {
        lineCounter: lines,
        prettyErrors: false,
      }).filter((d) => d.contents !== null)
      if (documents.length !== 1) {
        return failed('Apply one object at a time: this has ' + documents.length + '.')
      }
      const [document] = documents
      if (document!.errors.length) {
        const [error] = document!.errors
        const at = lines.linePos(error!.pos[0])
        return failed(
          `The manifest isn’t valid YAML (line ${at.line}, column ${at.col}): ${error!.message}`,
        )
      }
      const object = document!.toJSON() as KubeObject
      if (!object?.apiVersion || !object.kind || !object.metadata?.name) {
        return failed('A manifest needs apiVersion, kind and metadata.name.')
      }
      const definition = await resolveKind(cluster, kindFor(object.apiVersion, object.kind))
      const namespace = namespaceFor(definition, object.metadata.namespace)
      const { name } = object.metadata
      const decision = await changeAccess(
        cluster,
        definition,
        name,
        namespace,
        definition.kind === 'Namespace' ? (object.metadata.labels ?? {}) : undefined,
      )
      const before = await current(cluster, definition.kind, name, namespace)
      const verb = before ? 'Change' : 'Create'
      // A node's taints changed: said as what it does to them, in the Taints dialog's words.
      // (Only where its taints are all it changes: else it's said as any change to a Node, and
      // the diff shows the rest.)
      const given = (object.spec as { taints?: unknown } | undefined)?.taints
      const taints =
        definition.kind === 'Node' && before && Array.isArray(given) && onlyTaints(object, before)
          ? taintsDiff(before.spec?.taints, given)
          : undefined
      const request = (force: boolean): ChangeRequest => ({
        context: cluster,
        kind: definition.kind,
        name,
        namespace,
        change: {
          action: 'apply',
          object,
          fieldManager: FIELD_MANAGER,
          force,
        },
      })
      // Without taking fields over, it fails on other managers' (Helm's, Argo CD's, an HPA's…):
      // the person is told whose, and which.
      const conflicts = await kube.change({ ...request(false), dryRun: true })
      return propose(
        {
          access: decision,
          context: cluster,
          action: 'apply',
          target: { kind: definition.kind, name, namespace },
          title:
            (taints && taintsSaid(`Node ${name}`, taints, false)) ??
            `${verb} ${definition.apiKind} ${name}`,
          done:
            (taints && taintsSaid(`node ${name}`, taints, true)) ??
            `${before ? 'Changed' : 'Created'} ${definition.apiKind.toLowerCase()} ${name}`,
          reason,
          command: kubectl(
            cluster,
            namespace,
            'apply',
            '--server-side',
            '--force-conflicts',
            `--field-manager=${FIELD_MANAGER}`,
            '-f',
            `${name}.yaml`,
          ),
          manifest,
          takesOver:
            !conflicts.ok && conflicts.error.code === 'conflict'
              ? conflicts.error.message
              : undefined,
          before,
          reread: () => current(cluster, definition.kind, name, namespace),
          request: request(true),
        },
        extra,
      )
    },
  )

  server.registerTool(
    'scale',
    {
      title: 'Scale',
      description: `Sets how many replicas a Deployment, StatefulSet or ReplicaSet runs (or a custom workload that can be scaled), as kubectl scale does. ${waits}`,
      inputSchema: {
        cluster,
        kind,
        namespace: z.string().min(1),
        name: z.string().min(1),
        replicas: z.number().int().min(0).max(10_000),
        reason,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ cluster, kind, namespace, name, replicas, reason }, extra) => {
      const definition = await resolveKind(cluster, kind)
      const builtin = ['Deployment', 'StatefulSet', 'ReplicaSet'].includes(definition.kind)
      if (!builtin && !definition.subresources?.includes('scale')) {
        return failed(`${definition.label} can’t be scaled.`)
      }
      const decision = await changeAccess(cluster, definition, name, namespace)
      const read = async () =>
        data(
          await kube.get({
            context: cluster,
            kind: definition.kind,
            name,
            namespace,
            ...(builtin ? {} : { subresource: 'scale' as const }),
          }),
        )
      const before = await read()
      const from: number | undefined = before.spec?.replicas
      if (from === replicas)
        return text(`${name} already runs ${count(replicas)}: nothing to change.`)
      return propose(
        {
          access: decision,
          context: cluster,
          action: 'scale',
          target: { kind: definition.kind, name, namespace },
          title: `Scale ${definition.apiKind} ${name} to ${count(replicas)}`,
          done: `Scaled ${name} to ${count(replicas)}`,
          reason,
          command: kubectl(
            cluster,
            namespace,
            'scale',
            objectArg(definition.kind, name),
            `--replicas=${replicas}`,
          ),
          before,
          reread: read,
          request: {
            context: cluster,
            kind: definition.kind,
            name,
            namespace,
            change: {
              action: 'patch',
              patchType: 'merge',
              ...(builtin ? {} : { subresource: 'scale' as const }),
              patch: { spec: { replicas } },
            },
          },
        },
        extra,
      )
    },
  )

  server.registerTool(
    'restart',
    {
      title: 'Restart',
      description: `Restarts a Deployment’s, StatefulSet’s or DaemonSet’s pods, one by one as its rollout does, as kubectl rollout restart does. ${waits}`,
      inputSchema: { cluster, kind, namespace: z.string().min(1), name: z.string().min(1), reason },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ cluster, kind, namespace, name, reason }, extra) => {
      const definition = await resolveKind(cluster, kind)
      if (!['Deployment', 'StatefulSet', 'DaemonSet'].includes(definition.kind)) {
        return failed(
          `Only Deployments, StatefulSets and DaemonSets restart; ${definition.label} don’t.`,
        )
      }
      const decision = await changeAccess(cluster, definition, name, namespace)
      const read = async () =>
        data(await kube.get({ context: cluster, kind: definition.kind, name, namespace }))
      const before = await read()
      return propose(
        {
          access: decision,
          context: cluster,
          action: 'restart',
          target: { kind: definition.kind, name, namespace },
          title: `Restart ${definition.apiKind} ${name}`,
          done: `Restarted ${name}`,
          reason,
          command: kubectl(
            cluster,
            namespace,
            'rollout',
            'restart',
            objectArg(definition.kind, name),
          ),
          before,
          reread: read,
          request: {
            context: cluster,
            kind: definition.kind,
            name,
            namespace,
            change: {
              action: 'patch',
              patchType: 'strategic',
              patch: {
                spec: {
                  template: {
                    metadata: {
                      annotations: {
                        'kubectl.kubernetes.io/restartedAt': new Date().toISOString(),
                      },
                    },
                  },
                },
              },
            },
          },
        },
        extra,
      )
    },
  )

  server.registerTool(
    'delete_resource',
    {
      title: 'Delete a resource',
      description: `Deletes an object, as kubectl delete does (what it owns goes too). The person always approves deletions in Lumovi: the call waits for their answer up to a minute, then says it’s still waiting; then call wait_for_change, until they answer or ${WAIT} have passed.`,
      inputSchema: {
        cluster,
        kind,
        name: z.string().min(1),
        namespace: z.string().optional().describe('Its namespace, for namespaced kinds.'),
        reason,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ cluster, kind, name, namespace, reason }, extra) => {
      const definition = await resolveKind(cluster, kind)
      const where = namespaceFor(definition, namespace)
      const decision = await changeAccess(cluster, definition, name, where)
      const before = data(
        await kube.get({ context: cluster, kind: definition.kind, name, namespace: where }),
      )
      return propose(
        {
          access: decision,
          context: cluster,
          action: 'delete',
          target: { kind: definition.kind, name, namespace: where },
          title: `Delete ${definition.apiKind} ${name}`,
          done: `Deleted ${definition.apiKind.toLowerCase()} ${name}`,
          reason,
          command: kubectl(cluster, where, 'delete', objectArg(definition.kind, name)),
          before,
          request: {
            context: cluster,
            kind: definition.kind,
            name,
            namespace: where,
            change: {
              action: 'delete',
              propagation: 'Background',
              // This one: not another made since under its name.
              uid: before.metadata.uid!,
            },
          },
        },
        extra,
      )
    },
  )

  server.registerTool(
    'wait_for_change',
    {
      title: 'Wait for a change',
      description: `Waits for the person’s answer to a change you asked for, when the call that asked said it was still waiting: up to a minute a call. Says what became of it: made, rejected (with what the person said), or still waiting (call this again). Changes wait ${WAIT} at most.`,
      inputSchema: { id: z.string().min(1).describe('The id the change’s call gave.') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }, extra) => waitFor(id, extra),
  )
}

const count = (n: number) => `${n} ${n === 1 ? 'replica' : 'replicas'}`
