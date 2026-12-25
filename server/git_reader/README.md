# git_reader

Reads files from a public git repository over HTTP, without git. It finds the
current commit, then reads one file or one folder of exactly that commit.

It needs only network permission (`--allow-net`), writes nothing to disk, and
uses nothing but `fetch`, `node:zlib` and `node:crypto`.

## Example

```ts
import { GitReaderError, openRepository } from "./mod.ts";

try {
  const signal = AbortSignal.timeout(60_000); // for everything below
  const address = "https://example.org/plugins.git";
  const repository = await openRepository(address, { signal });
  console.log(repository.commit); // keep this to read the same version later

  const readme = await repository.readFile("README.md", signal);
  console.log(new TextDecoder().decode(readme));

  for (const file of await repository.readFolder("plugins/clock", signal)) {
    console.log(file.path, file.data.length, file.executable);
  }
} catch (error) {
  if (error instanceof GitReaderError) console.error(error.code, error.message);
  else throw error;
}
```

## API

`openRepository(address, options?)` connects and returns a `Repository`.

| Option      | Meaning                                                      |
| ----------- | ------------------------------------------------------------ |
| `commit`    | Read this commit (full id) instead of the one HEAD names now |
| `limits`    | Replace some of the limits below                             |
| `signal`    | Stops opening. Each read takes its own signal                |
| `userAgent` | Sent with every request                                      |

| `Repository`                | Gives                                                                        |
| --------------------------- | ---------------------------------------------------------------------------- |
| `url`                       | The address after any redirect                                               |
| `commit`                    | The commit every read comes from                                             |
| `format`                    | `sha1` or `sha256`, both are supported                                       |
| `readFile(path, signal?)`   | The bytes of one file                                                        |
| `listFolder(path, signal?)` | `path`, `id` and `executable` of every file below the folder, sorted by path |
| `readFolder(path, signal?)` | The same files with their `data`; all of them or an error                    |

Paths use `/` and start at the root of the repository, with no slash at the
start or end; `""` is the root folder. In a listing, paths start at the listed
folder. Bytes are what git stores: `.gitattributes` has no effect.

Every object is checked against its id, and only ids reached from the commit are
used. If the server supports partial fetch, only the needed folder listings and
files are downloaded. Otherwise the whole commit is, within the limits. Every
request asks for an answer without HTTP compression.

## Time limit

There is no built-in time limit: **without a signal, a silent server can keep a
call waiting forever**. The signal is also the only limit on response headers:
the byte limits cover the bodies of answers. Pass one to `openRepository` and to
every read:

```ts
await repository.readFolder("plugins/clock", AbortSignal.timeout(60_000));
```

An abort closes the connection and rejects with the signal's own reason, not
with a `GitReaderError`.

A `Repository` downloads one thing at a time. A call without a signal that meets
a silent server also holds up later calls; those can still be stopped by their
own signals.

## Errors

Every refusal is a `GitReaderError` with one of these codes. A caller's own
mistakes are not: a limit that is no number, or below zero, gives a
`RangeError`, and a user agent that HTTP does not allow a `TypeError`.

| Code                 | Meaning                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `address`            | Not a plain `http:` or `https:` address (no user, password, query or fragment)                                       |
| `redirect`           | A redirect to another host, from https to http, too many, or after the first request                                 |
| `http`               | Connection failure, or an HTTP status other than 200 (missing or private repository)                                 |
| `not-git`            | The address answers, but not as a git server. Static hosting gives this too                                          |
| `unsupported`        | The server lacks protocol version 2 or a needed feature, or compresses its answers; or the file is a Git LFS pointer |
| `refused`            | The server declined and said why                                                                                     |
| `commit-unavailable` | The server does not offer the requested commit                                                                       |
| `empty`              | HEAD names no commit, and `commit` was not given                                                                     |
| `protocol`           | The answer breaks the git protocol                                                                                   |
| `bad-object`         | Damaged or malformed data                                                                                            |
| `limit`              | One of the limits was reached                                                                                        |
| `unsafe-path`        | A name or file type that must not reach a file system                                                                |
| `not-found`          | No such file or folder in this commit                                                                                |

`unsafe-path` covers:

- links and submodules. `node_modules/.bin` often holds links;
- `..`, `.git`, and names that mean or look the same on some systems;
- names with nothing to see, control characters, line breaks, characters that
  change the direction of text, U+F000 to U+F0FF, and `/ \ :`;
- a dot, any kind of space or an invisible character at the end;
- names over 255 bytes, or not UTF-8;
- two names in one folder that differ only in case, Unicode form or invisible
  characters.

None of this matters outside the requested folder and the path to it.

Not covered: names that only Windows cannot store, such as `CON`, `aux.js` or
`a?b`, are returned. Letters that look alike, such as a Latin and a Cyrillic
`a`, are not detected.

## Limits

Defaults, from `DEFAULT_LIMITS`:

| Limit           | Default | Applies to                                             |
| --------------- | ------- | ------------------------------------------------------ |
| `downloadBytes` | 16 MiB  | Bytes of answers to one `Repository`, as they are sent |
| `unpackedBytes` | 64 MiB  | Everything one `Repository` unpacks                    |
| `listingBytes`  | 1 MiB   | One capability or reference listing                    |
| `objectBytes`   | 10 MiB  | One unpacked object                                    |
| `objects`       | 50,000  | Objects received by one `Repository`                   |
| `deltaDepth`    | 50      | Deltas on top of each other                            |
| `files`         | 2,000   | Files in one requested folder                          |
| `entries`       | 5,000   | Files and folders visited for one folder               |
| `depth`         | 10      | Nested folders, counted from the root                  |
| `pathBytes`     | 512     | One path, in UTF-8                                     |
| `redirects`     | 3       | Redirects of the first request                         |

The download, unpack and object limits are for the life of a `Repository`.
Failed and stopped downloads count as well. Open a new one for a fresh budget.

## What it does not do

- Write to disk, push, or read history, branches or tags by name.
- Send credentials, or use `ssh:` or `git:` addresses.
- Speak git protocol 0 or 1, or read static ("dumb") hosting.
- Read submodules or Git LFS content.
- Follow links.
- Detect SHA-1 collisions. A matching id means the same bytes, not safe bytes.
- Block private network addresses. A caller that takes addresses from others
  must check them.

## Commits that were never on a branch

A server may hand out any commit it stores, not only those on a branch. After a
forced push the old commit is often still there. GitHub also serves commits from
forks under the address of the original repository, so **a commit id does not
prove that the owner of the address published it**. If the id comes from someone
you do not trust, check where it came from first.

## Tests

`tests/git_reader_git_test.ts` compares the results with real git, served by
`git http-backend`. The other `tests/git_reader_*_test.ts` files cover packs,
the protocol, names and the calls above without git.
