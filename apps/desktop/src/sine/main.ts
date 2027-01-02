// oxlint-disable effecttsgo/node-builtin-import -- Electron must set paths synchronously before ready, and reads its own ASAR through Node's patched fs.
import * as NodeFS from "node:fs";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { app, BrowserWindow, Menu, protocol, screen, session } from "electron";
import { assetFor, entry, permit, policy, scenario, scheme } from "./policy.ts";

let stage = "startup";
const mode = scenario(NodeProcess.env.SINE_BENCH);
function fail() {
  report({ failure: stage });
  app.exit(1);
}
function report(data: object) {
  NodeProcess.stdout.write(JSON.stringify(data) + "\n");
}

async function run() {
  if (!mode || !app.isPackaged || NodeProcess.argv.length !== 1) return fail();
  if (NodeProcess.platform === "darwin") app.setActivationPolicy("prohibited");
  const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sine-bench-"));
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.enableSandbox();
  protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true } }]);
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-http-cache");
  stage = "ready";
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const scope = session.fromPartition("sine-synthetic", { cache: false });
  if (scope.isPersistent() || scope === session.defaultSession) return fail();
  scope.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  scope.setPermissionCheckHandler(() => false);
  scope.setDevicePermissionHandler(() => false);
  scope.setDisplayMediaRequestHandler((_request, reply) => reply(null));
  scope.on("will-download", (event) => event.preventDefault());
  scope.protocol.handle(scheme, (request) => {
    const file = assetFor(request.url, request.method);
    if (!file) return new Response(null, { status: 404 });
    let content = NodeFS.readFileSync(NodePath.join(__dirname, file.name), "utf8");
    if (file.type === "mainFrame") {
      content =
        mode === "empty"
          ? "<!doctype html><title>Sine</title>"
          : content.replace("SINE_SCENARIO", mode);
    }
    return new Response(content, {
      headers: {
        "Content-Type": file.mime + "; charset=utf-8",
        "Content-Security-Policy": policy,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  stage = "window";
  const win = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    paintWhenInitiallyHidden: false,
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: {
      session: scope,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
      webSecurity: true,
      navigateOnDragDrop: false,
      preload: NodePath.join(__dirname, "preload.cjs"),
    },
  });
  win.on("focus", fail);
  win.on("show", fail);
  const web = win.webContents;
  web.on("render-process-gone", fail);
  web.on("preload-error", fail);
  web.on("will-attach-webview", (event) => event.preventDefault());

  web.on("will-frame-navigate", (event) => {
    event.preventDefault();
  });
  web.on("will-redirect", (event) => event.preventDefault());
  let popupDenied = false;
  web.setWindowOpenHandler(() => {
    popupDenied = true;
    return { action: "deny" };
  });
  scope.webRequest.onBeforeRequest((request, reply) => {
    reply({
      cancel:
        request.webContentsId !== web.id ||
        !permit(request.url, request.method, request.resourceType),
    });
  });
  stage = "load";
  await web.loadURL(entry);
  if (web.getURL() !== entry || win.isVisible() || win.isFocused()) return fail();
  stage = "isolation";
  const valid: unknown = await web.executeJavaScript(`Boolean(
    window.sineSample?.sandboxed && window.sineSample.isolated &&
    Object.keys(window.sineSample).length === 2 && !window.require && !window.process &&
    !window.ipcRenderer && !window.electron && document.hidden &&
    (document.body.dataset.mode === undefined ? !document.body.children.length : document.querySelector("main"))
  )`);
  if (valid !== true) return fail();
  if (mode === "check") {
    stage = "popup";
    if (!(await web.executeJavaScript('window.open("about:blank") === null')) || !popupDenied)
      return fail();
    stage = "connect";
    if (!(await web.executeJavaScript('fetch("/app.js").then(() => false, () => true)')))
      return fail();
    stage = "subframe";
    const denied: unknown = await web.executeJavaScript(`new Promise((resolve) => {
      document.addEventListener("securitypolicyviolation", (event) => {
        resolve(event.effectiveDirective === "frame-src");
      }, {once:true});
      const frame = document.createElement("iframe");
      frame.src = "/index.html";
      document.body.append(frame);
    })`);
    if (denied !== true) return fail();
    stage = "ipc";
    if (
      !(await web.executeJavaScript(
        "Object.values(window.sineSample).every(value => value === true)",
      ))
    )
      return fail();
    stage = "navigation";
    const blocked = new Promise<boolean>((resolve) => {
      web.once("will-frame-navigate", (event) =>
        resolve(event.isMainFrame && event.defaultPrevented),
      );
    });
    await web.executeJavaScript('location.href = "sine-sample://app/forbidden"');
    if (!(await blocked) || web.getURL() !== entry) return fail();
    report({ mode, denied });
  } else {
    stage = "measure";
    const workload: unknown = await web.executeJavaScript(`[
      document.body.dataset.mode ?? "empty",
      Number(document.querySelector("section")?.dataset.cards ?? 0),
      Number(document.querySelector("section")?.dataset.edges ?? 0),
      document.querySelectorAll("svg g").length, document.querySelectorAll("svg line").length
    ]`);
    const snapshot = () =>
      report({
        mode,
        workload,
        scale: screen.getPrimaryDisplay().scaleFactor,
        elapsed: NodeProcess.uptime(),
        processes: app.getAppMetrics().map(({ pid, type, creationTime, cpu, memory }) => ({
          pid,
          type,
          creationTime,
          cpu: cpu.cumulativeCPUUsage,
          rssKiB: memory.workingSetSize,
        })),
      });
    await NodeTimersPromises.setTimeout(2000);
    snapshot();
    await NodeTimersPromises.setTimeout(60000);
    snapshot();
    // Let the external sampler finish reading the same live process tree.
    await NodeTimersPromises.setTimeout(NodeProcess.platform === "win32" ? 8500 : 1200);
  }
  stage = "cleanup";
  win.destroy();
  scope.protocol.unhandle(scheme);
  await scope.clearStorageData();
  app.quit();
}
NodeProcess.on("uncaughtException", fail);
void run().catch(fail);
