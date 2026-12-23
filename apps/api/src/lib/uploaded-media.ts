import { join } from 'node:path';
import { LocalFileStore, localStorageKeyPath, type FileStore, type StoredFileStat } from './file-store.js';
import { previousUploadsRoot, uploadsRoot } from './uploads-root.js';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * A folder of the uploads folder whose files were once written somewhere else.
 * New files go to `rootDir` only, where the storage limit is measured. A file
 * that is not there is read from `previousDir`, and a delete covers both.
 *
 * Files are never moved, so nothing has to run at startup, and it makes no
 * difference if both paths are the same folder, if `previousDir` does not
 * exist, or if two processes run at once.
 */
export class MovedFolderStore implements FileStore {
  readonly #current: LocalFileStore;
  readonly #previous: LocalFileStore;

  constructor(rootDir: string, previousDir: string) {
    this.#current = new LocalFileStore(rootDir);
    this.#previous = new LocalFileStore(previousDir);
  }

  get rootDir(): string {
    return this.#current.rootDir;
  }

  get previousDir(): string {
    return this.#previous.rootDir;
  }

  put(key: string, bytes: Uint8Array): Promise<void> {
    return this.#current.put(key, bytes);
  }

  async get(key: string, options?: Readonly<{ signal?: AbortSignal; maxBytes: number }>): Promise<Buffer> {
    try {
      return await this.#current.get(key, options);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return this.#previous.get(key, options);
  }

  async stat(key: string): Promise<StoredFileStat | null> {
    return await this.#current.stat(key) ?? await this.#previous.stat(key);
  }

  /** The path of the file on disk, for code that opens it itself. A file in neither folder gets its path in `rootDir`. */
  async locate(key: string): Promise<string> {
    const inPrevious = await this.#current.stat(key) === null && await this.#previous.stat(key) !== null;
    return localStorageKeyPath(inPrevious ? this.previousDir : this.rootDir, key);
  }

  /** Tries both folders, even when the first delete fails. */
  async delete(key: string): Promise<void> {
    try {
      await this.#current.delete(key);
    } finally {
      await this.#previous.delete(key);
    }
  }
}

/** Voice and video clips, by `clips.file_key`. */
export const clipFiles = new MovedFolderStore(join(uploadsRoot(), 'clips'), join(previousUploadsRoot(), 'clips'));

/** Custom emoji images, by the file name in `custom_emoji.image_url` (emoji-image.ts emojiStoredFilename). */
export const emojiFiles = new MovedFolderStore(join(uploadsRoot(), 'emoji'), join(previousUploadsRoot(), 'emoji'));

/** Workspace logos, by the file name in `orgs.logo_url` (workspace-identity.ts). */
export const workspaceLogoFiles = new LocalFileStore(join(uploadsRoot(), 'workspace-logos'));
