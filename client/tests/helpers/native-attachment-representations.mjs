// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { runIdentityCase } from "../e2e/identity-fixture.mjs";

const bytes = [0, 1, 37, 63, 35, 128, 255];
const filename = "what?#%3F.bin";
const encoded = "what%3F%23%253F.bin";
const suffixes = ["?download=%2f#one", "#two?literal=$&$1%25"];

function attachmentMarkdown(path) {
  return `[one](${path}${suffixes[0]})\n[two](${path}${suffixes[1]})`;
}

/** Resolve the rendered links in the real browser, then consume their bytes. */
async function renderedAttachmentBytes(session, expectedUrls) {
  const links = await session.poll(`(() => {
    const links = [...document.querySelectorAll('.toast-viewer a')];
    return links.length === 2 && links.map(a => ({ text: a.textContent, href: a.href }));
  })()`);
  assertEquals(links, expectedUrls.map((href, index) => ({ text: ["one", "two"][index], href })));
  const received = await session.evaluate(`Promise.all(${JSON.stringify(links)}.map(async ({ href }) => {
    const response = await fetch(href);
    return { status: response.status, bytes: [...new Uint8Array(await response.arrayBuffer())] };
  }))`);
  assertEquals(received, [{ status: 200, bytes }, { status: 200, bytes }]);
}

/** Browser upload and HTTP consumers share the exact original Unicode name. */
async function browserDownloadHeaders(session, url, prefix) {
  const cases = [
    { name: "資料.zip", fallback: "__.zip", extended: "%E8%B3%87%E6%96%99.zip" },
    { name: "тест.zip", fallback: "____.zip", extended: "%D1%82%D0%B5%D1%81%D1%82.zip" },
    { name: "📦.zip", fallback: "_.zip", extended: "%F0%9F%93%A6.zip" },
    { name: "資料.png", fallback: null, extended: null },
  ];
  const results = await session.evaluate(`(async () => {
    const results = [];
    for (const { name } of ${JSON.stringify(cases)}) {
      const form = new FormData();
      form.set('file', new File([new Uint8Array(${JSON.stringify(bytes)})], name));
      const upload = await fetch(${JSON.stringify(url("/_/api/files"))}, { method: 'POST', body: form });
      const downloads = [];
      for (const base of ${JSON.stringify([url("/_/api/files/"), url("/")])}) {
        for (const method of ['GET', 'HEAD']) {
          const response = await fetch(base + encodeURIComponent(name), { method });
          downloads.push({ method, status: response.status,
            disposition: response.headers.get('content-disposition'),
            bytes: [...new Uint8Array(await response.arrayBuffer())] });
        }
      }
      results.push({ status: upload.status, uploaded: await upload.json(), downloads });
    }
    return results;
  })()`);
  assertEquals(results, cases.map(({ name, fallback, extended }) => {
    const markdownUrl = `/${encodeURIComponent(name)}`;
    return {
      status: 200,
      uploaded: { filename: name, url: prefix + markdownUrl, markdownUrl },
      downloads: ["GET", "HEAD", "GET", "HEAD"].map(method => ({
        method, status: 200,
        disposition: fallback === null ? null : `attachment; filename="${fallback}"; filename*=UTF-8''${extended}`,
        bytes: method === "HEAD" ? [] : bytes,
      })),
    };
  }));
}

async function clickRenameOption(session, label) {
  await session.poll(`(() => {
    document.querySelector('[data-legacy-click]')?.removeAttribute('data-legacy-click');
    const modal = document.querySelector('[data-modal-top="true"]');
    const label = ${JSON.stringify(label)};
    const button = [...(modal?.querySelectorAll('button') ?? [])].find(el =>
      el.getBoundingClientRect().width && (
        el.textContent.trim() === label ||
        [...el.querySelectorAll('*')].some(child => child.textContent.trim() === label)
      ));
    button?.setAttribute('data-legacy-click', '1');
    return !!button;
  })()`);
  await session.click("[data-legacy-click]");
}

/** UI rename to root, saved Markdown and actual prefixed/unprefixed consumers. */
export async function exerciseAttachmentRepresentations(strategy) {
  if (strategy !== "move" && strategy !== "relink") return;
  const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS");
  const name = `attachment-representations-${strategy}`;
  await runIdentityCase(name, artifacts ? ["--artifacts", `${artifacts}/${name}`] : [], async ({ fixture, outcomes }) => {
    for (const prefix of ["", "/notes"]) {
      await fixture(prefix ? "prefixed" : "root", {
        prefix, initialPath: "/old/Root", authenticated: false,
        prepare: async ({ vault }) => {
          await Deno.mkdir(`${vault}/old`);
          await Deno.writeFile(`${vault}/old/${filename}`, new Uint8Array(bytes));
          await Deno.writeTextFile(`${vault}/old/Root.md`, attachmentMarkdown(encoded));
          await Deno.writeTextFile(`${vault}/Observer.md`, attachmentMarkdown(`old/${encoded}`));
        },
      }, async ({ session, api, url, vault, fill }) => {
        assertEquals(await session.evaluate("({ protocol: location.protocol, secure: isSecureContext })"), { protocol: "http:", secure: false });
        await renderedAttachmentBytes(session, suffixes.map(suffix => url(`/old/${encoded}${suffix}`)));
        const preview = await api("rename-preview?path=old%2FRoot&new_path=Root");
        assertEquals(preview.status, 200);
        assertEquals(preview.body, suffixes.map(suffix => ({ url: encoded + suffix, path: `old/${filename}`, kind: "same-folder", suffix, decoded: true })));
        await session.button("Edit", ".content-column");
        await session.button("Source", ".content-column");
        await session.poll("!!document.querySelector('.cm-content[contenteditable=true]')");
        await fill('input[placeholder="Folder (root)"]', "");
        await session.click('input[placeholder="Folder (root)"]');
        await session.key("Enter", { windowsVirtualKeyCode: 13 });
        await session.poll("document.body.innerText.includes('Move note with attachments')");
        await clickRenameOption(session, strategy === "move" ? "Move files with the note" : "Keep files, fix the links");
        await session.poll(`location.pathname === ${JSON.stringify(prefix + "/Root")} && !document.querySelector('.content-column .animate-spin')`);
        const note = await api("notes/Root");
        const target = strategy === "move" ? encoded : `old/${encoded}`;
        const expected = attachmentMarkdown(`./${target}`);
        assertEquals([note.status, note.body.path, note.body.content], [200, "Root", expected]);
        assertEquals(await Deno.readTextFile(`${vault}/Root.md`), expected);
        assertEquals((await api("notes/old/Root")).status, 404);
        assertEquals([...await Deno.readFile(`${vault}/${strategy === "move" ? filename : `old/${filename}`}`)], bytes);
        // A full reopen exercises persisted content and the built renderer.
        await session.goto(url("/Root"));
        await renderedAttachmentBytes(session, suffixes.map(suffix => url(`/${target}${suffix}`)));
        // Both download routes consume the same singly decoded filename.
        for (const suffix of suffixes) {
          const response = await fetch(url(`/_/api/files/${target}${suffix}`));
          assertEquals(response.status, 200);
          assertEquals([...new Uint8Array(await response.arrayBuffer())], bytes);
        }
        if (strategy === "move") {
          const query = new URLSearchParams({ old_path: `old/${filename}`, new_path: filename });
          assertEquals((await api(`files/rewrite-refs?${query}`, "POST")).status, 200);
          assertEquals((await api("notes/Observer")).body.content, expected);
          assertEquals(await Deno.readTextFile(`${vault}/Observer.md`), expected);
        } else {
          assertEquals((await api("notes/Observer")).body.content, attachmentMarkdown(`old/${encoded}`));
        }
        await session.goto(url("/Observer"));
        await renderedAttachmentBytes(session, suffixes.map(suffix => url(`/${target}${suffix}`)));
        await browserDownloadHeaders(session, url, prefix);
        outcomes.push({ prefix, strategy, preview: true, rootRename: true, savedMarkdown: true, renderedBytes: true, apiBytes: true, observerBytes: true, unicodeDownloadHeaders: true });
      });
    }
  });
}
