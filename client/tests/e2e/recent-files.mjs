import { runCase } from "./legacy-fixture.mjs";
import { cases } from "./legacy-native-cases.mjs";
import { searchTitleAndFolderConsumers } from "../helpers/native-search-order.mjs";

async function recentFiles(fixture) {
  const recent = await cases["recent-files"](fixture);
  await fixture.page.click('aside [title="Close sidebar"]');
  const searchConsumers = await searchTitleAndFolderConsumers(fixture);
  return { ...recent, searchConsumers };
}

await runCase("recent-files", recentFiles, {
  config: '[quickaccess]\nterm="titlemarker"\nsort="title"\nlimit=4\n',
});
