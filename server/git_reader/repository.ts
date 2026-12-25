// SPDX-License-Identifier: LGPL-3.0-only
/** One commit of a repository, read folder by folder where the server can. */

import {
  DEFAULT_LIMITS,
  type FileEntry,
  type GitObject,
  GitReaderError,
  type Limits,
  type ObjectFormat,
  type ObjectType,
  type OpenOptions,
  type Repository,
} from "./contract.ts";
import { ID_BYTES, isObjectId, objectId } from "./object_id.ts";
import { packObjectCount, readPack } from "./pack.ts";
import { connect, fetchPack } from "./protocol.ts";
import type { RequestContext } from "./transport.ts";
import {
  commitTree,
  findEntry,
  isLfsPointer,
  pathNames,
  quoted,
  safeEntries,
  type TreeEntry,
  utf8Length,
} from "./tree.ts";
import { createTurns } from "./turns.ts";

/** What one call hands to everything that works for it. */
export interface CallContext extends RequestContext {
  /** Told about unpacked bytes before they are made; throws to stop. */
  readonly spend: (bytes: number) => void;
  /** Told about a pack's objects before it is read; throws to stop. */
  readonly admit: (objects: number) => void;
  /** Told about work that was done; lets others run, and stops on an abort. */
  readonly work: (bytes: number) => Promise<void>;
}

export interface ObjectRequest {
  readonly wants: readonly string[];
  readonly depth?: 1;
  readonly filter?: "blob:none" | "tree:0";
}

/** Where a repository's objects come from: a server, or a test. */
export interface ObjectSource {
  readonly url: string;
  readonly format: ObjectFormat;
  /** Null when HEAD names no commit. */
  readonly head: string | null;
  /** Whether `filter` works, and single objects can be asked for later. */
  readonly partial: boolean;
  /** Objects by the id of their own bytes: what came, not what was wanted. */
  readonly fetch: (
    request: ObjectRequest,
    call: CallContext,
  ) => Promise<ReadonlyMap<string, GitObject>>;
}

export type Connect = (
  address: string,
  call: CallContext,
) => Promise<ObjectSource>;

/** The address may be `http:` or `https:`. `options.signal` stops only this call. */
export function openRepository(
  address: string,
  options: OpenOptions = {},
): Promise<Repository> {
  return openFrom(connectServer, address, options);
}

async function connectServer(
  address: string,
  call: CallContext,
): Promise<ObjectSource> {
  const remote = await connect(address, call);
  const { url, format, head, partial } = remote;
  return {
    url,
    format,
    head,
    partial,
    fetch: async (request, call) => {
      const { limits, signal, spend } = call;
      const onStart = (head: Uint8Array) =>
        call.admit(packObjectCount(head, limits.objects));
      const pack = await fetchPack(remote, { ...request, onStart }, call);
      return await readPack(pack, { format, limits, signal, spend });
    },
  };
}

/** `openRepository` with a replaceable source of objects. */
export async function openFrom(
  connectSource: Connect,
  address: string,
  options: OpenOptions,
): Promise<Repository> {
  const limits = completeLimits(options.limits);
  const pinned = options.commit;
  if (
    pinned !== undefined &&
    !Object.keys(ID_BYTES).some((format) =>
      isObjectId(format as ObjectFormat, pinned)
    )
  ) {
    throw new GitReaderError(
      "commit-unavailable",
      `${quoted(pinned)} is not a full commit id.`,
    );
  }
  const run = createCalls(limits, options.userAgent ?? "git/git-reader");
  return await run(options.signal, async (call) => {
    const source = await connectSource(address, call);
    const commit = pinned ?? source.head;
    if (commit === null) {
      throw new GitReaderError(
        "empty",
        "The repository has no commit at HEAD.",
      );
    }
    const store = createStore(source);
    const root = await openCommit(source, store, commit, pinned, call);
    const { format } = source;
    return createRepository(
      source,
      commit,
      { format, limits, store, root },
      run,
    );
  });
}

/** Fills in the defaults. A limit that compares as false would be no limit. */
function completeLimits(changes: Partial<Limits> = {}): Limits {
  const limits = { ...DEFAULT_LIMITS };
  for (const name of Object.keys(limits) as (keyof Limits)[]) {
    const value = changes[name];
    if (value === undefined) continue;
    if (typeof value !== "number" || !(value >= 0)) {
      throw new RangeError(`limits.${name} must be a number, zero or more`);
    }
    limits[name] = value;
  }
  return limits;
}

type RunCall = <T>(
  signal: AbortSignal | undefined,
  task: (call: CallContext) => Promise<T>,
) => Promise<T>;

/**
 * Runs the calls of one repository. All of them share one budget of bytes and
 * objects, and one count of the work done since others had a turn; each has its own signal. Time is the caller's to limit, with that signal.
 */
function createCalls(limits: Limits, userAgent: string): RunCall {
  let downloaded = 0;
  let unpacked = 0;
  let admitted = 0;
  const turns = createTurns();
  const receive = (bytes: number) => {
    // Counted even when refused: these bytes have already arrived.
    downloaded += bytes;
    if (downloaded > limits.downloadBytes) {
      throw new GitReaderError(
        "limit",
        `More than ${limits.downloadBytes} bytes were downloaded.`,
      );
    }
  };
  const spend = (bytes: number) => {
    // Not counted when refused: these bytes will never be made.
    if (unpacked + bytes > limits.unpackedBytes) {
      throw new GitReaderError(
        "limit",
        `The content is larger than ${limits.unpackedBytes} bytes.`,
      );
    }
    unpacked += bytes;
  };
  const admit = (objects: number) => {
    // Each object takes memory besides its bytes, so a pack's limit alone
    // would let many packs of tiny objects fill it.
    if (admitted + objects > limits.objects) {
      throw new GitReaderError(
        "limit",
        `The server sent more than ${limits.objects} objects.`,
      );
    }
    admitted += objects;
  };
  return async (signal, task) => {
    signal?.throwIfAborted();
    try {
      const result = await task({
        limits,
        userAgent,
        signal,
        receive,
        spend,
        admit,
        work: (bytes) => turns(bytes, signal),
      });
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      // Whatever broke because of the abort, the abort is the answer.
      signal?.throwIfAborted();
      throw error;
    }
  };
}

interface ObjectStore {
  /** Fetches those of these objects that are not here yet. */
  readonly ensure: (
    ids: readonly string[],
    request: Omit<ObjectRequest, "wants">,
    call: CallContext,
  ) => Promise<void>;
  /** Finds a name in a folder, whose listing is fetched if it is not here. */
  readonly find: (
    folder: string,
    name: string,
    call: CallContext,
  ) => Promise<TreeEntry | undefined>;
  /** An object that was asked for before. The bytes stay the store's own. */
  readonly get: (id: string, type: ObjectType) => Uint8Array;
}

/**
 * Keeps verified objects by id. Whatever a server sends besides what was
 * wanted is kept as well, but only an id reached from the commit finds it.
 */
function createStore(source: ObjectSource): ObjectStore {
  const empty = new Uint8Array();
  const objects = new Map<string, GitObject>([
    // Git has the empty folder built in, so a server may lack the object.
    [objectId(source.format, "tree", empty), { type: "tree", data: empty }],
  ]);
  const missing = (ids: readonly string[]) =>
    [...new Set(ids)].filter((id) => !objects.has(id));
  const fetchMissing: ObjectStore["ensure"] = async (ids, request, call) => {
    const wants = missing(ids);
    if (wants.length === 0) return;
    // Without partial fetch the commit came with everything there is.
    if (!source.partial && request.depth === undefined) {
      throw leftOut(wants[0]);
    }
    const fetched = await source.fetch({ wants, ...request }, call);
    for (const [id, object] of fetched) {
      // The first object under an id stays. Another one could only be a SHA-1
      // collision, and must not change what was already read.
      if (!objects.has(id)) objects.set(id, object);
    }
  };
  // Some servers (googlesource.com) read `tree:0` as "no listing at all", and
  // leave out even the folder that was asked for by its id.
  let omitsListings = false;
  // One fetch at a time, so two calls never download the same object.
  const fetchInTurn = createQueue();
  const ensure: ObjectStore["ensure"] = async (ids, request, call) => {
    if (missing(ids).length === 0) return;
    await fetchInTurn(call.signal, () => fetchMissing(ids, request, call));
  };
  const ensureListing = async (id: string, call: CallContext) => {
    if (objects.has(id)) return;
    await fetchInTurn(call.signal, async () => {
      if (!omitsListings) {
        await fetchMissing([id], { filter: "tree:0" }, call);
        omitsListings = !objects.has(id);
      }
      // Brings the folders below as well. Nothing is left to fetch here if
      // the first request, or another call, brought the listing.
      await fetchMissing([id], { filter: "blob:none" }, call);
    });
  };
  const get: ObjectStore["get"] = (id, type) => {
    const object = objects.get(id);
    if (!object) throw leftOut(id);
    if (object.type !== type) {
      throw new GitReaderError(
        "bad-object",
        `The object ${id} is a ${object.type}, not a ${type}.`,
      );
    }
    return object.data;
  };
  // What was found under "<folder id>/<name>", and what was not there. A large
  // folder is read once per name, also when several calls want it at once.
  const lookups = new Map<string, TreeEntry>();
  const absent = new Set<string>();
  const lookUpInTurn = createQueue();
  const find: ObjectStore["find"] = async (folder, name, call) => {
    const key = `${folder}/${name}`;
    if (!lookups.has(key) && !absent.has(key)) {
      await ensureListing(folder, call);
      await lookUpInTurn(call.signal, async () => {
        if (lookups.has(key) || absent.has(key)) return;
        const data = get(folder, "tree");
        const found = await findEntry(data, source.format, name, call.work);
        if (found) lookups.set(key, found);
        else rememberAbsent(absent, key);
      });
    }
    return lookups.get(key);
  };
  return { ensure, find, get };
}

/** Any number of names can be asked for, so only the latest are kept. */
const ABSENT_NAMES = 1000;

function rememberAbsent(absent: Set<string>, key: string): void {
  absent.add(key);
  // A set gives its oldest member first.
  if (absent.size > ABSENT_NAMES) absent.delete(absent.values().next().value!);
}

const leftOut = (id: string) =>
  new GitReaderError("protocol", `The server did not send the object ${id}.`);

/** Runs tasks one after another. A failed task does not affect the next. */
function createQueue() {
  let last: Promise<void> = Promise.resolve();
  return async (signal: AbortSignal | undefined, task: () => Promise<void>) => {
    const before = last;
    const done = Promise.withResolvers<void>();
    // A task that gives up waiting must not let the next one start early.
    last = before.then(() => done.promise);
    try {
      await unlessAborted(before, signal);
      await task();
    } finally {
      done.resolve();
    }
  };
}

/** Waits for a promise that never rejects, or until the caller gives up. */
async function unlessAborted(
  promise: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  let stop = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal?.reason);
  });
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    // The signal is the caller's, and may live much longer than this call.
    signal?.removeEventListener("abort", stop);
  }
}

/** Fetches the commit, and gives the id of its root folder. */
async function openCommit(
  source: ObjectSource,
  store: ObjectStore,
  commit: string,
  pinned: string | undefined,
  call: CallContext,
): Promise<string> {
  const { format, partial } = source;
  const message = `The server does not offer the commit ${commit}.`;
  if (pinned && !isObjectId(format, commit)) {
    throw new GitReaderError("commit-unavailable", message);
  }
  let data: Uint8Array;
  try {
    const request = {
      depth: 1,
      filter: partial ? "tree:0" : undefined,
    } as const;
    await store.ensure([commit], request, call);
    data = store.get(commit, "commit");
  } catch (error) {
    if (pinned && meansNoCommit(error, commit)) {
      // With the reason, because this can be a guess: see below.
      throw new GitReaderError(
        "commit-unavailable",
        `${message} ${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }
  return commitTree(data, format);
}

/**
 * Whether an error is about the commit: the id names something else, or the
 * server refuses it, and not because of access or load. Servers word that
 * refusal differently ("not our ref <id>", "want <id> not valid"), but name
 * the id.
 */
function meansNoCommit(
  error: unknown,
  commit: string,
): error is GitReaderError {
  return error instanceof GitReaderError && error.message.includes(commit) &&
    (error.code === "refused" || error.code === "bad-object");
}

/** An opened commit and what is needed to read it. */
interface Snapshot {
  readonly format: ObjectFormat;
  readonly limits: Limits;
  readonly store: ObjectStore;
  /** The id of the commit's root folder. */
  readonly root: string;
}

function checkDepth(depth: number, limits: Limits): void {
  if (depth > limits.depth) {
    throw new GitReaderError(
      "limit",
      `Folders are nested deeper than ${limits.depth}.`,
    );
  }
}

const checkCount = (count: number, limit: number, what: string) => {
  if (count > limit) {
    throw new GitReaderError(
      "limit",
      `The folder has more than ${limit} ${what}.`,
    );
  }
};

const notFound = (message: string) => new GitReaderError("not-found", message);

/** Walks down from the root, fetching one folder listing at a time. */
async function findPath(
  { store, root }: Snapshot,
  names: readonly string[],
  call: CallContext,
): Promise<TreeEntry> {
  let entry: TreeEntry = { name: "", kind: "folder", id: root };
  for (const name of names) {
    if (entry.kind !== "folder") {
      throw notFound(`${quoted(entry.name)} is not a folder.`);
    }
    const found = await store.find(entry.id, name, call);
    if (!found) throw notFound(`${quoted(name)} does not exist.`);
    entry = found;
    checkKind(entry);
  }
  return entry;
}

/** Refuses what is neither a file nor a folder. */
function checkKind({ kind, name }: TreeEntry): void {
  if (kind === "other") {
    throw new GitReaderError(
      "unsafe-path",
      `${quoted(name)} is a link, a submodule or of an unknown type.`,
    );
  }
}

/**
 * Lists every file below a folder, level by level. A few objects can describe
 * billions of paths, so the work is bounded by the paths and not by objects,
 * and each folder is checked before anything below it is fetched.
 */
async function listFiles(
  snapshot: Snapshot,
  path: string,
  call: CallContext,
): Promise<FileEntry[]> {
  const { format, limits, store } = snapshot;
  const names = pathNames(path, limits);
  checkDepth(names.length, limits);
  const top = await findPath(snapshot, names, call);
  if (top.kind !== "folder") throw notFound(`${quoted(path)} is not a folder.`);

  // Paths and depth count from the root, so readFile can read what is listed.
  const above = path === "" ? 0 : utf8Length(path) + 1;
  let depth = names.length;
  let level = [{ id: top.id, prefix: "" }];
  let entries = 0;
  const files: FileEntry[] = [];
  while (level.length > 0) {
    // The first request brings all levels. Later ones only ask for folders
    // the server left out, or for those below an already known folder.
    const ids = level.map((folder) => folder.id);
    await store.ensure(ids, { filter: "blob:none" }, call);
    depth++;
    const next: typeof level = [];
    for (const { id, prefix } of level) {
      for (const entry of safeEntries(store.get(id, "tree"), format)) {
        checkCount(++entries, limits.entries, "files and folders");
        await call.work(entry.name.length);
        checkKind(entry);
        const path = prefix + entry.name;
        if (above + utf8Length(path) > limits.pathBytes) {
          throw new GitReaderError("limit", `${quoted(path)} is too long.`);
        }
        if (entry.kind === "folder") {
          checkDepth(depth, limits);
          next.push({ id: entry.id, prefix: `${path}/` });
        } else {
          checkCount(files.length + 1, limits.files, "files");
          const executable = entry.kind === "executable";
          files.push({ path, id: entry.id, executable });
        }
      }
    }
    level = next;
  }
  // No two paths are equal: names in one folder differ.
  return files.sort((a, b) => a.path < b.path ? -1 : 1);
}

/** Gives the content of files, each in bytes of its own. */
async function readFiles(
  { limits, store }: Snapshot,
  files: readonly { readonly path: string; readonly id: string }[],
  call: CallContext,
): Promise<Uint8Array[]> {
  await store.ensure(files.map((file) => file.id), {}, call);
  let total = 0;
  const contents = files.map(({ path, id }) => {
    const data = store.get(id, "blob");
    if (isLfsPointer(data)) {
      throw new GitReaderError(
        "unsupported",
        `${quoted(path)} is stored with Git LFS, not in the repository.`,
      );
    }
    // One object can be the content of every file, so the copies made below
    // can be far larger than what was unpacked.
    total += data.length;
    if (total > limits.unpackedBytes) {
      throw new GitReaderError(
        "limit",
        `The files are larger than ${limits.unpackedBytes} bytes together.`,
      );
    }
    return data;
  });
  // Copies, so a caller can change them. Not `slice`, which for a node Buffer
  // gives a view of the same bytes.
  return contents.map((data) => new Uint8Array(data));
}

function createRepository(
  { url }: ObjectSource,
  commit: string,
  snapshot: Snapshot,
  run: RunCall,
): Repository {
  return Object.freeze<Repository>({
    url,
    commit,
    format: snapshot.format,
    readFile: (path, signal) =>
      run(signal, async (call) => {
        const names = pathNames(path, snapshot.limits);
        checkDepth(names.length - 1, snapshot.limits);
        const { kind, id } = await findPath(snapshot, names, call);
        if (kind === "folder") throw notFound(`${quoted(path)} is a folder.`);
        const [data] = await readFiles(snapshot, [{ path, id }], call);
        return data;
      }),
    listFolder: (path, signal) =>
      run(signal, (call) => listFiles(snapshot, path, call)),
    readFolder: (path, signal) =>
      run(signal, async (call) => {
        const files = await listFiles(snapshot, path, call);
        const contents = await readFiles(snapshot, files, call);
        return files.map((file, at) => ({ ...file, data: contents[at] }));
      }),
  });
}
