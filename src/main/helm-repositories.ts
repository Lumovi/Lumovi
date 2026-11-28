/**
 * The desktop app's chart repositories (LMV-354): a file of Lumovi's own (0600, in its data
 * folder), for every cluster. A sign-in's password or token is in it only as the system's
 * keychain encrypts it (Electron's safeStorage: the macOS Keychain, Windows' DPAPI, or a Secret
 * Service such as GNOME Keyring or KWallet), never in clear text, nor sealed with a key anyone has:
 * where there's no keychain to use (Linux without a Secret Service that answers), none is kept.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { safeStorage } from 'electron'
import type { KeptRepository, RepositoryKeeper } from '@backend/helm/repositories'
import { CHART_NAME, REPOSITORY_ID } from '@shared/helm-repositories'

/** Why no sign-in is kept where there's no keychain. */
export const NO_KEYCHAIN =
  'This computer has no keychain Lumovi can use, and Lumovi won’t write a password to a file. Add the repository without a sign-in, or set up a keychain (such as GNOME Keyring or KWallet), then open this again.'

/**
 * On Linux, the tag of what's sealed with no keychain's key: where the Secret Service it names is
 * missing or fails, Chromium seals with a key it has built in, the same everywhere, which anyone
 * who reads the file could open. A Secret Service's seal is tagged otherwise (v11). Elsewhere v10
 * is the keychain's own (the macOS Keychain's, Windows' DPAPI's), and there's no such key.
 */
const ANYONES_KEY = 'v10'

/** As it's written: each repository, with its sign-in's secret as the keychain encrypted it. */
interface Written {
  repositories: (KeptRepository & { secret?: string })[]
}

/** What's asked of the keychain: its asynchronous methods alone (Electron 46 has no others). */
type Keychain = Pick<
  typeof safeStorage,
  | 'isAsyncEncryptionAvailable'
  | 'encryptStringAsync'
  | 'decryptStringAsync'
  | 'getSelectedStorageBackend'
>

export class DesktopRepositories implements RepositoryKeeper {
  readonly kept = 'computer' as const

  constructor(
    private readonly file: string,
    /** Electron's safeStorage, asked each time it's used (the tests stand in for it). */
    private readonly keychain: () => Keychain,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  async noSignIns(): Promise<string | undefined> {
    const keychain = this.keychain()
    if (!(await keychain.isAsyncEncryptionAvailable())) return NO_KEYCHAIN
    if (this.platform !== 'linux') return undefined
    // On Linux, a Secret Service it named (GNOME Keyring, KWallet) alone: its plain text, or one
    // it couldn't say (not ready yet, or new to it), isn't a keychain.
    if (['basic_text', 'unknown'].includes(keychain.getSelectedStorageBackend())) return NO_KEYCHAIN
    // Nor is one it names that isn't there or doesn't answer, which only its seal tells: one with
    // the key anyone has.
    try {
      return this.#anyonesKey(await keychain.encryptStringAsync('Lumovi')) ? NO_KEYCHAIN : undefined
    } catch {
      return NO_KEYCHAIN
    }
  }

  /** Whether a seal is one anyone could open (on Linux, Chromium's built-in key's). */
  #anyonesKey(sealed: Buffer): boolean {
    return this.platform === 'linux' && sealed.subarray(0, 3).toString('latin1') === ANYONES_KEY
  }

  async list(): Promise<KeptRepository[]> {
    return this.#read().map(({ secret: _secret, ...repository }) => repository)
  }

  async put(repository: KeptRepository, secret: string | null | undefined): Promise<void> {
    const signIn = repository.username !== undefined && secret !== null
    // Sealed first: the file is read and written after it, with nothing awaited between, so what
    // another save or a removal did meanwhile stays as they left it.
    let sealed: string | undefined
    if (signIn && secret !== undefined) {
      const refused = await this.noSignIns()
      if (refused) throw new Error(refused)
      const seal = await this.keychain().encryptStringAsync(secret)
      // (The keychain gone since it was asked: never written with the key anyone has.)
      if (this.#anyonesKey(seal)) throw new Error(NO_KEYCHAIN)
      sealed = seal.toString('base64')
    }
    const written = this.#read()
    const before = written.find((r) => r.id === repository.id)
    // (Edited without a new one: the one it had.)
    if (signIn && secret === undefined) sealed = before?.secret
    const next = { ...repository, ...(sealed ? { secret: sealed } : {}) }
    this.#write(
      before ? written.map((r) => (r.id === repository.id ? next : r)) : [...written, next],
    )
  }

  async remove(id: string): Promise<void> {
    this.#write(this.#read().filter((r) => r.id !== id))
  }

  async secret(id: string): Promise<string | undefined> {
    const sealed = this.#read().find((r) => r.id === id)?.secret
    if (!sealed) return undefined
    // One sealed with the key anyone has isn't Lumovi's (it never writes one): it's taken out of
    // the file, never trusted, and its sign-in is asked for again.
    if (this.#anyonesKey(Buffer.from(sealed, 'base64'))) {
      this.#write(
        this.#read().map((r) => {
          if (r.id !== id || r.secret !== sealed) return r
          const { secret: _anyones, ...without } = r
          return without
        }),
      )
      return undefined
    }
    if (await this.noSignIns()) return undefined
    try {
      const { result, shouldReEncrypt } = await this.keychain().decryptStringAsync(
        Buffer.from(sealed, 'base64'),
      )
      // (The keychain's key has changed since it was sealed: sealed again, as it is now, where the
      // file still holds what was opened, so a sign-in saved meanwhile isn't written over. What
      // can't be is kept as it was, and still opens.)
      if (shouldReEncrypt) {
        try {
          const again = await this.keychain().encryptStringAsync(result)
          if (!this.#anyonesKey(again)) {
            const resealed = again.toString('base64')
            this.#write(
              this.#read().map((r) =>
                r.id === id && r.secret === sealed ? { ...r, secret: resealed } : r,
              ),
            )
          }
        } catch {
          // (As it was.)
        }
      }
      return result
    } catch {
      // Another keychain's (a computer restored from another's backup): as if none were saved.
      return undefined
    }
  }

  /** What's kept: what doesn't read as a repository is as if it weren't there. */
  #read(): Written['repositories'] {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    try {
      const { repositories } = JSON.parse(text) as Partial<Written>
      return (Array.isArray(repositories) ? repositories : []).filter(
        (r) =>
          r &&
          typeof r === 'object' &&
          REPOSITORY_ID.test(r.id) &&
          typeof r.name === 'string' &&
          (r.kind === 'http' || r.kind === 'oci') &&
          typeof r.url === 'string' &&
          Array.isArray(r.charts) &&
          r.charts.every((c) => typeof c === 'string' && CHART_NAME.test(c)) &&
          (r.username === undefined || typeof r.username === 'string') &&
          (r.secret === undefined || typeof r.secret === 'string'),
      )
    } catch {
      return []
    }
  }

  /** Written whole, then put in place: never half a file, and only Lumovi's account reads it. */
  #write(repositories: Written['repositories']): void {
    const next = `${this.file}.next`
    writeFileSync(next, `${JSON.stringify({ repositories } satisfies Written, null, 2)}\n`, {
      mode: 0o600,
    })
    renameSync(next, this.file)
  }
}
