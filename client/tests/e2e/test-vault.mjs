import { runCase } from "./legacy-fixture.mjs";
import { cases } from "./legacy-native-cases.mjs";
import { exerciseRenderConsumers } from "../helpers/native-render-consumers.mjs";
await runCase("test-vault", cases["test-vault"]);
await exerciseRenderConsumers();
