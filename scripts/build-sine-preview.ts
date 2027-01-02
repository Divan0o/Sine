#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Esbuild from "esbuild";
import Plist from "plist";
import desktop from "../apps/desktop/package.json" with { type: "json" };
import sine from "../apps/sine/package.json" with { type: "json" };

const compatibleMac = Schema.is(
  Schema.Struct({
    CFBundleIdentifier: Schema.Literal("com.divano.desk.mac"),
    CFBundleShortVersionString: Schema.Literal(sine.version),
    CFBundleVersion: Schema.Literal(String(sine.sineBuild)),
    DivanoPreviousVersion: Schema.Literal(sine.sinePrevious),
  }),
);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class BuildError extends Schema.TaggedError<BuildError>()("SinePreviewBuildError", {
  cause: Schema.Defect(),
}) {}

export const buildPreview = Effect.fn("SinePreview.build")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const root = path.resolve(import.meta.dirname, "..");
  const stage = yield* fs.makeTempDirectoryScoped({ prefix: "sine-stage-" });
  const output = path.join(root, "apps/desktop/build/sine-preview");
  const dependencies = path.join(root, "apps/desktop/node_modules");
  const renderer = "apps/web/src/sine/";
  const shell = "apps/desktop/src/sine/";
  const plist = yield* fs.readFileString(path.join(root, "divano/macos/Info.plist"));
  const metadata = yield* Effect.try({
    try: () => Plist.parse(plist),
    catch: (cause) => new BuildError({ cause }),
  });
  if (!compatibleMac(metadata) || !Number.isSafeInteger(sine.sineBuild) || sine.sineBuild < 1)
    return yield* new BuildError({ cause: "Sine release metadata mismatch" });
  if (yield* fs.exists(output)) return yield* new BuildError({ cause: "Output exists: " + output });
  const runtime = path.join(dependencies, "electron/dist");
  if (!(yield* fs.exists(path.join(runtime, "version"))))
    return yield* new BuildError({
      cause: "Run apps/desktop/scripts/ensure-electron-runtime.mjs first",
    });
  if (
    (yield* fs.readFileString(path.join(runtime, "version"))).trim() !==
    desktop.dependencies.electron
  )
    return yield* new BuildError({ cause: "Unexpected Electron version" });
  const version = sine.version + "-preview." + sine.sineBuild;
  const files = ["index.html", "app.css", "app.js", "main.cjs", "preload.cjs"];
  for (const name of ["index.html", "app.css"]) {
    yield* fs.copyFile(path.join(root, renderer, name), path.join(stage, name));
  }
  for (const [source, name] of [
    [renderer + "benchmark.tsx", "app.js"],
    [shell + "main.ts", "main.cjs"],
    [shell + "preload.ts", "preload.cjs"],
  ] as const) {
    const browser = name === "app.js";
    const bundle = yield* Effect.tryPromise({
      try: () =>
        Esbuild.build({
          absWorkingDir: root,
          entryPoints: [source],
          outfile: path.join(stage, name),
          platform: browser ? "browser" : "node",
          format: browser ? "iife" : "cjs",
          bundle: true,
          minify: true,
          metafile: true,
          jsx: "automatic",
          define: { "process.env.NODE_ENV": '"production"' },
          external: browser ? [] : ["electron"],
        }),
      catch: (cause) => new BuildError({ cause }),
    });
    for (const file of Object.keys(bundle.metafile.inputs)) {
      const input = file.replaceAll("\\", "/");
      if (input.startsWith(browser ? renderer : shell)) continue;
      if (
        browser &&
        /^node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:react|react-dom|scheduler)\//u.test(
          input,
        )
      )
        continue;
      return yield* new BuildError({ cause: "Unexpected dependency: " + input });
    }
  }
  const manifest = {
    name: "sine-sample",
    version,
    main: "main.cjs",
    description: "Sine offline benchmark",
    author: "Divano",
    private: true,
    build: {
      appId: "com.divano.sine.sample",
      productName: "Sine Sample",
      files,
      buildVersion: String(sine.sineBuild),
      directories: { output },
      electronDist: runtime,
      electronVersion: desktop.dependencies.electron,
      asar: true,
      npmRebuild: false,
      electronFuses: {
        runAsNode: false,
        grantFileProtocolExtraPrivileges: false,
        enableNodeOptionsEnvironmentVariable: false,
        enableNodeCliInspectArguments: false,
        onlyLoadAppFromAsar: true,
        enableEmbeddedAsarIntegrityValidation: platform !== "linux",
        resetAdHocDarwinSignature: platform === "darwin",
      },
      mac: { identity: null, extendInfo: { LSBackgroundOnly: true } },
      linux: { executableName: "sine-sample" },
    },
  };
  yield* fs.writeFileString(path.join(stage, "package.json"), yield* encodeManifest(manifest));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(
    yield* HostProcess.ExecutablePath,
    [
      path.join(dependencies, "electron-builder/cli.js"),
      "--projectDir",
      stage,
      "--dir",
      "--publish",
      "never",
    ],
    {
      cwd: stage,
      stdout: "inherit",
      stderr: "inherit",
      env: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
      extendEnv: true,
    },
  );
  const code = yield* spawner.exitCode(command);
  if (code !== 0) return yield* new BuildError({ cause: "electron-builder failed: " + code });
});

if (import.meta.main) {
  Command.run(
    Command.make("build-sine-preview", {}, () => Effect.scoped(buildPreview())),
    { version: sine.version },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
