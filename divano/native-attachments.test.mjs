import * as NodeOS from "node:os";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { fixture, approveLive } from "./bot-fixture.mjs";
import { assertTextCommand } from "./harness-fixture.mjs";
import {
  attachmentSchema,
  stageAttachment,
  sweepAttachments,
} from "../apps/sine/src/bot/attachments.ts";
import { decide } from "../apps/sine/src/bot/approvals.ts";
import { validCheckpoint } from "../apps/sine/src/bot/checkpoint.ts";
import { hash, knownIssues } from "../apps/sine/src/bot/guards.ts";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { pendingReviews } from "../apps/sine/src/bot/projections.ts";
import { TextProvider } from "../apps/sine/src/bot/provider.ts";
import { historyOf, sendTurn } from "../apps/sine/src/bot/workbench.ts";
import { inbox } from "../apps/sine/src/remote/projection.ts";

const sha256 = (buf) => NodeCrypto.createHash("sha256").update(buf).digest("hex");
const pngChunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
};
function makePng(width = 2, height = 2, extra = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...extra,
    pngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
function makeJpeg(width = 2, height = 2, extra = Buffer.alloc(0), tail = Buffer.alloc(0)) {
  const sof = Buffer.from([
    0xff,
    0xc0,
    0x00,
    0x08,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
  ]);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x09, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x12, 0x34,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    extra,
    sof,
    sos,
    Buffer.from([0xff, 0xd9]),
    tail,
  ]);
}
const ticketFor = (s, id) => s.get("SELECT * FROM approval_tickets WHERE job_id=?", id);
const assertControlled = (fn) =>
  NodeAssert.throws(fn, (err) => err instanceof Error && knownIssues.includes(err.message));

function setup(t) {
  const f = fixture(t);
  const e = f.engine();
  e.s.db.exec(attachmentSchema);
  return { f, e };
}

NodeTest.test(
  "stageAttachment validates types, credentials, metadata, image shape and idempotency",
  (t) => {
    const { f, e } = setup(t);
    const png = makePng();
    const key = NodeCrypto.randomUUID();
    const stagedPng = stageAttachment(
      e.s,
      { key, name: "截图.png", mime: "image/png", base64: png.toString("base64") },
      f.now,
    );
    NodeAssert.equal(stagedPng.mime, "image/png");
    NodeAssert.equal(stagedPng.digest, sha256(png));
    NodeAssert.equal(stagedPng.size, png.length);
    NodeAssert.deepEqual(
      stageAttachment(
        e.s,
        { key, name: "截图.png", mime: "image/png", base64: png.toString("base64") },
        f.now,
      ),
      stagedPng,
    );
    assertControlled(() =>
      stageAttachment(
        e.s,
        { key, name: "other.png", mime: "image/png", base64: png.toString("base64") },
        f.now,
      ),
    );

    const jpg = makeJpeg();
    const stagedJpg = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "photo.JPG",
        mime: "image/jpeg",
        base64: jpg.toString("base64"),
      },
      f.now,
    );
    NodeAssert.equal(stagedJpg.digest, sha256(jpg));

    const note = Buffer.from("核对摘要内容", "utf8");
    const stagedTxt = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "notes.txt",
        mime: "text/plain",
        base64: note.toString("base64"),
      },
      f.now,
    );
    NodeAssert.equal(stagedTxt.digest, sha256(note));

    const badCases = [
      { name: ".env", mime: "text/plain", base64: note.toString("base64") },
      { name: "id_ed25519", mime: "text/plain", base64: note.toString("base64") },
      { name: "cert.pem", mime: "text/plain", base64: note.toString("base64") },
      { name: "soul.md", mime: "text/plain", base64: note.toString("base64") },
      { name: "../bad.txt", mime: "text/plain", base64: note.toString("base64") },
      { name: "bad.jpg", mime: "image/png", base64: png.toString("base64") },
      {
        name: "secret.txt",
        mime: "text/plain",
        base64: Buffer.from("token=abc123").toString("base64"),
      },
      {
        name: "key.txt",
        mime: "text/plain",
        base64: Buffer.from("-----BEGIN PRIVATE KEY-----").toString("base64"),
      },
      {
        name: "bom.txt",
        mime: "text/plain",
        base64: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), note]).toString("base64"),
      },
      { name: "nul.txt", mime: "text/plain", base64: Buffer.from("ok\0bad").toString("base64") },
      {
        name: "apng.png",
        mime: "image/png",
        base64: makePng(2, 2, [pngChunk("acTL", Buffer.alloc(8))]).toString("base64"),
      },
      {
        name: "meta.png",
        mime: "image/png",
        base64: makePng(2, 2, [pngChunk("eXIf", Buffer.from("exif"))]).toString("base64"),
      },
      {
        name: "textmeta.png",
        mime: "image/png",
        base64: makePng(2, 2, [pngChunk("tEXt", Buffer.from("a\0b"))]).toString("base64"),
      },
      {
        name: "exif.jpg",
        mime: "image/jpeg",
        base64: makeJpeg(2, 2, Buffer.from([0xff, 0xe1, 0x00, 0x04, 0x00, 0x00])).toString(
          "base64",
        ),
      },
      {
        name: "tail.jpg",
        mime: "image/jpeg",
        base64: makeJpeg(2, 2, Buffer.alloc(0), Buffer.from([1, 2])).toString("base64"),
      },
      { name: "huge.png", mime: "image/png", base64: makePng(4000, 4000).toString("base64") },
      { name: "bad.png", mime: "image/png", base64: note.toString("base64") },
      { name: "bad.txt", mime: "text/plain", base64: "not-base64!!" },
    ];
    for (const c of badCases) {
      assertControlled(() => stageAttachment(e.s, { key: NodeCrypto.randomUUID(), ...c }, f.now));
    }
    NodeAssert.equal(sweepAttachments(e.s, f.now + 31 * 60_000), 3);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM job_attachments").n, 0);
  },
);

NodeTest.test(
  "sendTurn binds attachments, enforces replay/bodyOnly/budget/history/experience and desktop-only L3",
  async (t) => {
    const { f, e } = setup(t);
    const trial = startTrial(e, {
      botId: f.botId,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      once: true,
      draft: "- 提交报告\n- 提交报告\n- 核查时间",
      material: "- 已核对发布范围和回退步骤\n- 已核对回退步骤",
      checks: ["发布范围", "回退步骤"],
    });
    await Promise.all(e.active.values());
    const root = e.s.get(
      "SELECT root_job_id FROM harness_trials WHERE trial_id=?",
      trial,
    ).root_job_id;
    await approveLive(e, root);

    const a1 = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "note.txt",
        mime: "text/plain",
        base64: Buffer.from("附件资料甲").toString("base64"),
      },
      f.now,
    );
    const a2 = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "pic.png",
        mime: "image/png",
        base64: makePng().toString("base64"),
      },
      f.now,
    );
    const huge = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "huge.txt",
        mime: "text/plain",
        base64: Buffer.from("甲".repeat(4100)).toString("base64"),
      },
      f.now,
    );

    assertControlled(() =>
      sendTurn(e, {
        botId: f.botId,
        generation: 1,
        key: NodeCrypto.randomUUID(),
        prompt: "超限",
        previous: "",
        attachmentIds: [huge.id],
      }),
    );
    const turnKey = NodeCrypto.randomUUID();
    const req = {
      botId: f.botId,
      generation: 1,
      key: turnKey,
      prompt: "请分析",
      previous: "",
      attachmentIds: [a1.id, a2.id],
    };
    const first = sendTurn(e, req);
    NodeAssert.equal(sendTurn(e, req), first);
    assertControlled(() => sendTurn(e, { ...req, attachmentIds: [a2.id, a1.id] }));
    assertControlled(() => sendTurn(e, { ...req, generation: 2 }));
    NodeAssert.equal(f.sent.length, 0);

    const ticket = ticketFor(e.s, first);
    const preview = JSON.parse(ticket.preview_json);
    const payload = JSON.parse(ticket.payload_json);
    NodeAssert.equal(ticket.risk_level, "L3");
    NodeAssert.deepEqual(preview.attachments, [a1, a2]);
    NodeAssert.match(preview.diff, /附件资料甲/);
    NodeAssert.match(preview.diff, /本机已审批经验/);
    NodeAssert.equal(payload.scope, hash(f.job(first).scope_json));
    NodeAssert.equal(payload.preview, hash(preview.diff));

    // Desktop-only enforcement: mobile receives no revision token.
    const review = pendingReviews(e.s, f.now).find((r) => r.jobId === first);
    const view = inbox(
      e,
      { device: { id: NodeCrypto.randomUUID() }, digest: "local-fixture" },
      () => {},
    );
    NodeAssert.equal(view.tickets.find((x) => x.id === review.id).revision, null);
    NodeAssert.throws(() =>
      decide(
        e.s,
        f.provider,
        () => ({ decision: "approve", ticketId: review.id, token: review.token }),
        e.clock,
      ),
    );

    // Bound attachment cannot be overwritten via SQL trigger.
    NodeAssert.throws(() =>
      e.s.run("UPDATE job_attachments SET name='evil.txt' WHERE attachment_id=?", a1.id),
    );
    NodeAssert.equal(sweepAttachments(e.s, f.now + 99 * 60_000), 1); // only unbound huge.txt swept
    NodeAssert.ok(validCheckpoint(e.s, f.job(first)));

    await approveLive(e, first);
    NodeAssert.equal(f.job(first).status, "completed");
    NodeAssert.equal(f.sent.length, 1);

    assertControlled(() =>
      sendTurn(e, {
        botId: f.botId,
        generation: 1,
        key: NodeCrypto.randomUUID(),
        prompt: "冲突",
        previous: first,
        bodyOnly: true,
        attachmentIds: [a1.id],
      }),
    );
    const follow = sendTurn(e, {
      botId: f.botId,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      prompt: "继续",
      previous: first,
    });
    NodeAssert.equal(historyOf(e, follow)[0].id, first);
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "codex injects verified 0600 --image temp file and deletes it; antigravity blocks images",
  async (t) => {
    const { f, e } = setup(t);
    const png = makePng(3, 3);
    const img = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "shot.png",
        mime: "image/png",
        base64: png.toString("base64"),
      },
      f.now,
    );
    const binary = NodePath.join(f.home, "offline-cli");
    const provider = new TextProvider(f.home, binary);
    provider.binding = () => f.binding;
    f.provider.prepare = (job) => provider.prepare(job);
    NodeFS.writeFileSync(
      binary,
      [
        "#!/bin/zsh -f",
        'print -rl -- "$@" > arguments',
        'img=""',
        'while (( $# )); do [[ "$1" == "--image" ]] && img="$2"; shift; done',
        'if [[ -n "$img" ]]; then /usr/bin/stat -f "%Lp" "$img" > img_mode; /usr/bin/shasum -a 256 "$img" | /usr/bin/awk \'{print $1}\' > img_hash; fi',
        "/bin/cat > input",
        ...[
          { type: "thread.started", thread_id: "offline" },
          { type: "item.completed", item: { type: "agent_message", text: "ok" } },
          { type: "turn.completed" },
        ].map((frame) => "print -r -- '" + JSON.stringify(frame) + "'"),
      ].join("\n") + "\n",
      { mode: 0o700 },
    );

    const id = sendTurn(e, {
      botId: f.botId,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      prompt: "看图",
      previous: "",
      attachmentIds: [img.id],
    });
    const dir = f.job(id).workspace_path;
    NodeAssert.deepEqual(NodeFS.readdirSync(dir), []);
    await approveLive(e, id);
    NodeAssert.equal(f.job(id).status, "completed");
    const args = NodeFS.readFileSync(NodePath.join(dir, "arguments"), "utf8").trim().split("\n");
    assertTextCommand(args, f.binding.model_id);
    NodeAssert.equal(args[args.indexOf("view_image") - 1], "--disable");
    const imgIdx = args.indexOf("--image");
    NodeAssert.ok(imgIdx > 0 && args[imgIdx + 1].startsWith(dir + "/.img-"));
    NodeAssert.equal(args.at(-1), "-");
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "img_mode"), "utf8").trim(), "600");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(dir, "img_hash"), "utf8").trim(),
      img.digest,
    );
    NodeAssert.ok(!NodeFS.existsSync(args[imgIdx + 1]));

    // Antigravity must block image attachments at both enqueue and provider send.
    const img2 = stageAttachment(
      e.s,
      {
        key: NodeCrypto.randomUUID(),
        name: "shot2.png",
        mime: "image/png",
        base64: png.toString("base64"),
      },
      f.now,
    );
    f.binding = {
      provider_id: "antigravity",
      model_id: "gemini-test",
      account_stamp: "A",
      connection_stamp: "C",
    };
    const agyBot = e.configure({
      name: "AGY",
      slug: "agy",
      provider: "antigravity",
      model: "gemini-test",
      files: false,
    });
    assertControlled(() =>
      sendTurn(e, {
        botId: agyBot,
        generation: 1,
        key: NodeCrypto.randomUUID(),
        prompt: "看图",
        previous: "",
        attachmentIds: [img2.id],
      }),
    );
    const agyJob = { ...f.job(id), provider_id: "antigravity" };
    await NodeAssert.rejects(async () =>
      provider.prepare(agyJob).send({ ...f.action(id), status: "executing" }),
    );
  },
);

NodeTest.test(
  "ImageIO and desktop file sanitization produce daemon-compatible immutable bytes",
  {
    skip: NodeOS.type() !== "Darwin",
  },
  async (t) => {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const f = fixture(t);
    const exe = NodePath.join(f.home, "CheckAttachment");
    execFileSync(
      "/usr/bin/swiftc",
      [
        "-parse-as-library",
        "-swift-version",
        "5",
        ...["DraftAttachments.swift", "Packaging/CheckAttachment.swift"].map((name) =>
          fileURLToPath(new URL("./macos/" + name, import.meta.url)),
        ),
        "-o",
        exe,
      ],
      { timeout: 90000 },
    );
    const rows = JSON.parse(
      execFileSync(exe, [f.home], { timeout: 20000, stdio: ["ignore", "pipe", "pipe"] }),
    );
    NodeAssert.deepEqual(
      rows.map((row) => row.mime),
      ["image/png", "image/jpeg", "text/plain"],
    );
    for (const row of rows) {
      const staged = stageAttachment(f.engine().s, row, f.now);
      NodeAssert.equal(
        staged.digest,
        NodeCrypto.createHash("sha256").update(Buffer.from(row.base64, "base64")).digest("hex"),
      );
      NodeAssert.equal(staged.name, row.name);
    }
  },
);
