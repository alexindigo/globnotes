// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { parse } from "yaml";

Deno.test("release workflow: publication requires same-commit CI on every supported tag", async () => {
  const ci = parse(
    await Deno.readTextFile(
      new URL("../.github/workflows/ci.yml", import.meta.url),
    ),
  );
  const docker = parse(
    await Deno.readTextFile(
      new URL("../.github/workflows/docker.yml", import.meta.url),
    ),
  );
  assertEquals(ci.on, {
    push: { branches: ["main", "v2"], tags: ["v*"] },
    pull_request: null,
    workflow_call: null,
  });
  assertEquals(docker.on, { push: { tags: ["v*"] } });
  assertEquals(docker.jobs.verify, {
    uses: "./.github/workflows/ci.yml",
    permissions: { contents: "read", actions: "read" },
  });
  assertEquals(ci.permissions, { contents: "read" });
  assertEquals(ci.jobs.evidence.permissions, {
    contents: "read",
    actions: "read",
  });
  assertEquals(docker.jobs.publish.needs, "verify");
  assertEquals(docker.jobs.publish.permissions, {
    contents: "read",
    packages: "write",
  });
  assertEquals(docker.concurrency, {
    group: "docker-publish",
    queue: "max",
    "cancel-in-progress": false,
  });

  assertEquals(Object.keys(ci.jobs), [
    "evidence",
    "checks",
    "native",
    "test",
    "docker-build",
  ]);
  assertEquals(ci.jobs.test.needs, ["evidence", "checks", "native"]);
  assertEquals(ci.jobs.test.if, "always()");
  assertEquals(ci.jobs.native.strategy, {
    "fail-fast": false,
    matrix: { shard: ["1/3", "2/3", "3/3"] },
  });
  for (const name of ["checks", "native"]) {
    assertEquals(ci.jobs[name].needs, "evidence");
    assertEquals(
      ci.jobs[name].if,
      "needs.evidence.outputs.run-tests != 'false'",
    );
  }
  for (
    const job of [
      ci.jobs.evidence,
      ci.jobs["docker-build"],
      docker.jobs.publish,
    ]
  ) {
    assertEquals(job.if, undefined);
  }

  // Both job-level and step-level success bypasses would weaken this boundary.
  for (const workflow of [ci, docker]) {
    for (const name of Object.keys(workflow.jobs)) {
      const job = workflow.jobs[name];
      assertEquals(job["continue-on-error"], undefined, name);
      for (const step of job.steps ?? []) {
        assertEquals(step["continue-on-error"], undefined, name);
      }
    }
  }
  for (
    const [job, expected] of [
      [ci.jobs.evidence, { ref: "${{ github.sha }}", "fetch-depth": 0 }],
      [ci.jobs.checks, { ref: "${{ github.sha }}" }],
      [ci.jobs.native, { ref: "${{ github.sha }}" }],
      [ci.jobs["docker-build"], { ref: "${{ github.sha }}" }],
      [docker.jobs.publish, {
        ref: "${{ github.sha }}",
        "fetch-depth": 0,
        "fetch-tags": true,
      }],
    ]
  ) {
    assertEquals(job.steps[0], {
      uses: "actions/checkout@v7",
      with: expected,
    });
  }
  assertEquals(docker.jobs.publish.steps.slice(1, 3), [
    {
      name: "Require the tag to match VERSION",
      run: 'scripts/check-release-version.sh "$GITHUB_REF_NAME"',
    },
    {
      name: "Decide whether to publish latest",
      id: "latest",
      run: 'scripts/docker-latest-tag.sh "$GITHUB_REF_NAME"',
    },
  ]);
  const build = ci.jobs["docker-build"].steps.at(-1);
  assertEquals(build, {
    name: "Build image",
    uses: "docker/build-push-action@v7",
    with: { context: ".", push: false },
  });
  const publish = docker.jobs.publish.steps.at(-1);
  assertEquals(publish.if, undefined);
  assertEquals(publish.with.push, true);
  assertEquals(
    publish.with["build-args"],
    "GLOBNOTES_REVISION=${{ github.sha }}",
  );
});
