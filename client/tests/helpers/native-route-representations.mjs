// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { runIdentityCase } from "../e2e/identity-fixture.mjs";

const route = "/notes/Route%25%3F%23";
const query = "?option=one&option=two";
const content = [
  "# Heading One", "", "Selection text.", "",
  "[[#Heading One]] and [[#Heading One|Here]]", "",
  "[Source](#source:L3)", "", "[View](#view:L3)", "",
  "[[Other|Other note]]", "",
  "[External](http://external.invalid/)", "",
].join("\n");
const headingLinks = '.toast-viewer a[href="#heading-one"]';
const locationParts = "[location.pathname, location.search, location.hash]";

async function expectLineConsumer(session, mode) {
  if (mode === "source") {
    await session.poll("!!document.querySelector('.cm-content')");
    await session.evaluate("document.querySelector('.cm-content').focus()");
    await session.poll("getSelection().toString() === 'Selection text.'");
  } else {
    const highlighted = await session.read(".toast-viewer .line-highlight", `({
      lines: [...document.querySelectorAll('.toast-viewer .line-highlight')].map(el => el.textContent),
      editor: !!document.querySelector('.cm-content, .ProseMirror')
    })`);
    assertEquals(highlighted, { lines: ["Selection text."], editor: false });
  }
}

async function expectExternalBrowserAction(session) {
  // Observe the delegated handler before suppressing the browser default.
  for (const change of ["protocol", "port", "hostname"]) {
    const prevented = await session.evaluate(`(() => {
      const link = document.querySelector('.toast-viewer a[href="http://external.invalid/"]');
      const target = new URL(location.href);
      target.hash = '#source:L3';
      const change = ${JSON.stringify(change)};
      if (change === 'protocol') target.protocol = 'https:';
      if (change === 'port') target.port = target.port === '8081' ? '8082' : '8081';
      if (change === 'hostname') target.hostname = 'external.invalid';
      const originalHref = link.href;
      link.href = target.href;
      let intercepted;
      document.addEventListener('click', event => {
        intercepted = event.defaultPrevented;
        event.preventDefault();
      }, { once: true });
      link.click();
      link.href = originalHref;
      return intercepted;
    })()`);
    assertEquals(prevented, false, `browser owns navigation when the ${change} changes`);
  }
}

async function exerciseNote({ session, url }, prefix, vaultRoot) {
  const noteRoute = vaultRoot + route;
  const pathname = prefix + noteRoute;
  for (const mode of ["source", "view"]) {
    const hash = `#${mode}:L3`;
    await session.goto(url(`${noteRoute}.md${query}${hash}`));
    await session.poll(`location.pathname === ${JSON.stringify(pathname)} && location.hash === ${JSON.stringify(hash)}`);
    await expectLineConsumer(session, mode);
    assertEquals(await session.evaluate(locationParts), [pathname, query, hash]);
  }

  await session.goto(url(noteRoute + query));
  const headings = await session.read(headingLinks, `[...document.querySelectorAll(${JSON.stringify(headingLinks)})]
    .map(a => [a.textContent, a.classList.contains('unresolved')])`);
  assertEquals(headings, [["#Heading One", false], ["Here", false]]);
  const history = await session.evaluate("history.length");
  for (const label of ["#Heading One", "Here"]) {
    await session.click(headingLinks, { text: label });
    assertEquals(await session.evaluate(`[...${locationParts}, history.length]`), [pathname, query, "", history]);
  }
  await expectExternalBrowserAction(session);
  assertEquals(await session.evaluate(locationParts), [pathname, query, ""]);

  for (const mode of ["view", "source"]) {
    const hash = `#${mode}:L3`;
    await session.click(`.toast-viewer a[href="${hash}"]`);
    await expectLineConsumer(session, mode);
    assertEquals(await session.evaluate(locationParts), [pathname, query, hash]);
  }

  const other = `${vaultRoot}/Other`;
  await session.goto(url(noteRoute));
  await session.click(`.toast-viewer a[href="${prefix}${other}"]`);
  await session.poll(`location.pathname === ${JSON.stringify(prefix + other)} && document.querySelector('.toast-viewer')?.textContent.includes('Other note')`);
}

/** Exercise the built router and worker-rendered link consumers in both layouts. */
export async function exerciseRouteRepresentations() {
  const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS");
  const args = artifacts ? ["--artifacts", `${artifacts}/route-representations`] : [];
  await runIdentityCase("route-representations", args, async ({ fixture, outcomes }) => {
    for (const prefix of ["", "/notes"]) {
      await fixture(prefix ? "prefixed" : "unprefixed", {
        prefix,
        initialPath: route,
        prepare: async ({ vault }) => {
          await Deno.mkdir(`${vault}/notes`);
          await Deno.writeTextFile(`${vault}/notes/Route%?#.md`, content);
          await Deno.writeTextFile(`${vault}/Other.md`, "# Other note\n");
        },
      }, async fixture => {
        const { api, session } = fixture;
        assertEquals(await session.evaluate("({ protocol: location.protocol, secure: isSecureContext })"), { protocol: "http:", secure: false });
        assertEquals((await api("vaults")).body.layout.mode, "root");
        await exerciseNote(fixture, prefix, "");
        outcomes.push({ prefix, layout: "root" });

        const created = await api("vaults", "POST", {
          action: "create", operationId: crypto.randomUUID(), name: "work",
          everybodyElse: "view",
        });
        assertEquals([created.status, created.body.status], [200, "available"]);
        assertEquals((await api("vaults")).body.layout.mode, "named");
        // The existing disk note is readable in both layouts even though
        // the note creation API disallows '?' in new names.
        await exerciseNote(fixture, prefix, "/globnotes");
        outcomes.push({ prefix, layout: "named" });
      });
    }
  });
}
