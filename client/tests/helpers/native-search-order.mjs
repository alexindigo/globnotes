// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { titleOrderRows, titleOrderAscending } from "../../../tests/helpers/search_order_fixture.ts";

/** Real Home window -> Show more -> sorted Search, plus path-owned folders. */
export async function searchTitleAndFolderConsumers(f) {
  for (const row of titleOrderRows) {
    const content = row.title ? `# ${row.title}\n\ntitlemarker` : "titlemarker";
    const created = await f.api("notes", "POST", { path: row.path, content });
    assertEquals(created.status, 200);
    assertEquals(await Deno.readTextFile(`${f.vault}/${row.path}.md`), content);
  }
  const first = await f.api("search?term=titlemarker&sort=title&order=asc&limit=5");
  assertEquals(first.status, 200);
  assertEquals(first.body.map(row => row.path), titleOrderAscending.slice(0, 5));
  await f.page.goto(f.baseUrl + "/");
  const noteLinks = `Array.from(document.querySelectorAll('.content-column a[href^="/"]')).map(a=>decodeURIComponent(a.getAttribute('href').slice(1))).filter(path=>${JSON.stringify(titleOrderAscending)}.includes(path))`;
  const home = await f.page.read('a[title="Show more"]', noteLinks);
  assertEquals(await f.page.evaluate("({protocol:location.protocol,secure:isSecureContext})"), { protocol: "http:", secure: false });
  assertEquals(home, titleOrderAscending.slice(0, 4));
  await f.page.click('a[title="Show more"]');
  await f.page.poll("location.pathname==='/_/search' && new URLSearchParams(location.search).get('sortBy')==='3' && new URLSearchParams(location.search).get('term')==='titlemarker'");
  const search = await f.page.poll(`(()=>{const rows=${noteLinks};return rows.length===${titleOrderAscending.length} && rows;})()`);
  assertEquals(search, titleOrderAscending);
  assertEquals(await f.page.evaluate("Array.from(document.querySelectorAll('.content-column button')).map(button=>button.textContent.trim()).filter(text=>text.startsWith('Sort By:'))"), ["Sort By: Title"]);

  for (const [path, title] of [["Real/child/n", "Flat display"], ["Direct", "Phantom/slash"]]) {
    assertEquals((await f.api("notes", "POST", { path, content: `# ${title}\n\nidentitymarker` })).status, 200);
  }
  await f.page.goto(f.baseUrl + "/_/search?term=identitymarker");
  await f.page.click('.content-column [role="switch"][aria-checked="true"]');
  const folders = `Array.from(document.querySelectorAll('.content-column a[href^="/_/search?"]')).map(a=>new URL(a.href).searchParams.get('folder')).filter(folder=>folder!==null)`;
  const rootFolder = '.content-column a[href*="folder=Real"]';
  const root = await f.page.read(rootFolder, folders);
  assertEquals(root, ["Real"]);
  await f.page.click(rootFolder);
  await f.page.poll("new URLSearchParams(location.search).get('folder')==='Real'");
  const nested = await f.page.read('.content-column a:is([href*="folder=Real/child"],[href*="folder=Real%2Fchild"])', folders);
  assertEquals(nested, ["Real/child"]);
  return { home, search, folders: [...root, ...nested] };
}
