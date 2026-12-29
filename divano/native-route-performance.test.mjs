import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { bindAttempt, createReceiver } from "../apps/sine/src/bot/cards.ts";
import { configureTrigger, routeViews } from "../apps/sine/src/bot/forms.ts";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { BotStore } from "../apps/sine/src/bot/store.ts";
import { moveTask, trackPage } from "../apps/sine/src/bot/taskOrder.ts";
import { sendTurn } from "../apps/sine/src/bot/workbench.ts";

const uuid = () => NodeCrypto.randomUUID();
const ids = (page) => page.jobs.map((j) => j.id);

function referenceRouteViews(s) {
  return s
    .all(
      `SELECT r.edge_id id,source_id sourceId,target_id targetId,src.bot_id sourceBot,dst.bot_id targetBot,
 src.short_id sourceShort,dst.short_id targetShort,r.mode,r.auto_submit autoSubmit,r.revision,
 coalesce((SELECT root FROM project_steps ps WHERE ps.edge=r.edge_id LIMIT 1),'') projectId,
 (SELECT count(*) FROM form_deliveries WHERE edge_id=r.edge_id AND state='pending') pending,
 coalesce((SELECT j.status FROM form_deliveries d
 JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
 JOIN job_runs j ON j.job_id=a.job_id WHERE d.edge_id=r.edge_id
 ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'needs_verification' THEN 1 WHEN 'needs_approval' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END,
 d.round_no DESC,a.attempt_no DESC LIMIT 1),'idle') status
 FROM card_edges r JOIN task_cards src ON src.card_id=r.source_id JOIN task_cards dst ON dst.card_id=r.target_id
 WHERE r.enabled=1 AND NOT EXISTS (
 SELECT 1 FROM project_steps ps JOIN project_runs pr ON pr.root=ps.root
 WHERE ps.edge=r.edge_id AND pr.state IN ('failed','completed','cancelled')) ORDER BY r.rowid`,
    )
    .map((r) => {
      if (r.pending && !["running", "needs_verification", "needs_approval"].includes(r.status))
        r.status = "pending";
      return r;
    });
}

function insertJob(s, botId, status, now, rootId = undefined) {
  const id = uuid();
  s.run(
    `INSERT INTO job_runs(job_id,bot_id,root_job_id,thread_id,trigger_source,status,title,input_prompt,
    objective_digest,workspace_mode,auth_generation,provider_id,model_id,created_at,updated_at,thinking_level)
    VALUES(?,?,?,?,'desktop_chat',?,'t','p','digest','task_folder',1,'codex','test',?,?,'medium')`,
    id,
    botId,
    rootId ?? id,
    uuid(),
    status,
    now,
    now,
  );
  return id;
}

function insertSubmission(s, originId, now, parentId = originId) {
  const id = uuid();
  s.run(
    "INSERT INTO form_submissions(id,origin,request_key,signature,parent_id,body,created_at) VALUES(?,?,?,?,?,?,?)",
    id,
    originId,
    uuid(),
    "sig",
    parentId,
    "body",
    now,
  );
  return id;
}

function insertDelivery(
  s,
  { submissionId, edgeId, targetId, state, roundNo = null, edgeRev = 1, cardRev = 1 },
) {
  const id = uuid();
  s.run(
    "INSERT INTO form_deliveries(id,submission_id,edge_id,edge_rev,target_id,card_rev,state,automatic,round_no) VALUES(?,?,?,?,?,?,?,0,?)",
    id,
    submissionId,
    edgeId,
    edgeRev,
    targetId,
    cardRev,
    state,
    roundNo,
  );
  return id;
}

function assertRoutesMatch(s, label) {
  NodeAssert.deepEqual(
    routeViews(s).map((r) => ({ ...r })),
    referenceRouteViews(s).map((r) => ({ ...r })),
    label,
  );
}

NodeTest.test(
  "routeViews cache matches reference SQL across priority, retries, shared targets, direct SQL, rollbacks and peer connections",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const s = e.s;
    const botA = f.botId;
    const botB = e.configure({ ...settings, slug: "peer-b", name: "乙" });
    const botC = e.configure({ ...settings, slug: "peer-c", name: "丙" });

    // First call inside a rolled-back transaction must cleanly reinstall on next call.
    s.db.exec("BEGIN");
    NodeAssert.deepEqual(routeViews(s), []);
    s.db.exec("ROLLBACK");
    NodeAssert.deepEqual(routeViews(s), []);

    // Temp schema stays out of persistent sqlite_master.
    NodeAssert.equal(s.get("SELECT 1 FROM sqlite_master WHERE name LIKE '__sine_r%'"), undefined);

    const srcA = sendTurn(e, {
      botId: botA,
      generation: 1,
      previous: "",
      key: uuid(),
      prompt: "A",
    });
    await approveLive(e, srcA);
    const srcB = sendTurn(e, {
      botId: botB,
      generation: 1,
      previous: "",
      key: uuid(),
      prompt: "B",
    });
    await approveLive(e, srcB);

    const edgeSharedA = configureTrigger(e, {
      sourceId: srcA,
      botId: botC,
      label: "共享",
      mode: "manual",
      autoSubmit: false,
    });
    const sharedCard = s.get(
      "SELECT target_id FROM card_edges WHERE edge_id=?",
      edgeSharedA,
    ).target_id;
    const edgeSharedB = configureTrigger(e, {
      sourceId: srcB,
      targetId: sharedCard,
      mode: "manual",
      autoSubmit: false,
    });
    const edgeSolo = configureTrigger(e, {
      sourceId: srcA,
      botId: botB,
      label: "单独",
      mode: "manual",
      autoSubmit: false,
    });
    const soloCard = s.get("SELECT target_id FROM card_edges WHERE edge_id=?", edgeSolo).target_id;

    assertRoutesMatch(s, "initial idle edges");

    // Mutating the returned array/objects must never corrupt the cache.
    const mutated = routeViews(s);
    mutated[0].status = "corrupted";
    mutated.pop();
    assertRoutesMatch(s, "after caller mutation");

    // Shared card: edgeSharedA has round 1 completed, edgeSharedB has round 2 failed.
    const subA1 = insertSubmission(s, srcA, f.now);
    insertDelivery(s, {
      submissionId: subA1,
      edgeId: edgeSharedA,
      targetId: sharedCard,
      state: "accepted",
      roundNo: 1,
    });
    const jobA1 = insertJob(s, botC, "completed", f.now);
    bindAttempt(s, sharedCard, jobA1, 1, 1);
    assertRoutesMatch(s, "shared edge A round 1 completed");

    const subB2 = insertSubmission(s, srcB, f.now);
    insertDelivery(s, {
      submissionId: subB2,
      edgeId: edgeSharedB,
      targetId: sharedCard,
      state: "accepted",
      roundNo: 2,
    });
    const jobB2 = insertJob(s, botC, "failed", f.now);
    bindAttempt(s, sharedCard, jobB2, 2, 1);
    assertRoutesMatch(s, "shared edge B round 2 failed");

    // Priority over newer completed attempt + pending override rules.
    const subS1 = insertSubmission(s, srcA, f.now);
    insertDelivery(s, {
      submissionId: subS1,
      edgeId: edgeSolo,
      targetId: soloCard,
      state: "accepted",
      roundNo: 1,
    });
    const jobS1 = insertJob(s, botB, "queued", f.now);
    bindAttempt(s, soloCard, jobS1, 1, 1);
    assertRoutesMatch(s, "queued");

    const subS2 = insertSubmission(s, srcA, f.now);
    insertDelivery(s, {
      submissionId: subS2,
      edgeId: edgeSolo,
      targetId: soloCard,
      state: "accepted",
      roundNo: 2,
    });
    const jobS2 = insertJob(s, botB, "completed", f.now);
    bindAttempt(s, soloCard, jobS2, 2, 1);
    assertRoutesMatch(s, "older queued beats newer completed");

    const subSP = insertSubmission(s, srcA, f.now);
    const pendingDelivery = insertDelivery(s, {
      submissionId: subSP,
      edgeId: edgeSolo,
      targetId: soloCard,
      state: "pending",
    });
    assertRoutesMatch(s, "pending overrides queued");

    // Direct s.db.prepare status upgrades through priority tiers.
    const updJob = s.db.prepare("UPDATE job_runs SET status=? WHERE job_id=?");
    for (const status of [
      "needs_approval",
      "needs_verification",
      "running",
      "needs_verification",
      "needs_approval",
      "blocked",
      "completed",
    ]) {
      updJob.run(status, jobS1);
      assertRoutesMatch(s, `direct prepare job_runs status=${status}`);
    }

    // Retry attempt_no tie-break on the same round.
    const jobS2Retry = insertJob(s, botB, "cancelled", f.now);
    bindAttempt(s, soloCard, jobS2Retry, 2, 2);
    s.run("DELETE FROM form_deliveries WHERE id=?", pendingDelivery);
    assertRoutesMatch(s, "retry attempt_no=2 wins over attempt_no=1");

    // Direct s.run updates on card_attempts, task_cards.short_id, card_edges, and bot rename.
    s.run("UPDATE card_attempts SET attempt_no=3 WHERE job_id=?", jobS2);
    assertRoutesMatch(s, "direct card_attempts attempt_no update");
    s.run("UPDATE task_cards SET short_id='C-900' WHERE card_id=?", soloCard);
    assertRoutesMatch(s, "direct task_cards short_id update");
    s.run("UPDATE bots SET display_name='已改名' WHERE bot_id=?", botB);
    assertRoutesMatch(s, "bot rename");
    s.run(
      "UPDATE card_edges SET revision=revision+1, mode='auto', auto_submit=1 WHERE edge_id=?",
      edgeSolo,
    );
    assertRoutesMatch(s, "direct card_edges update");

    // Project step and project terminal state transitions.
    const projRoot = insertJob(s, botA, "running", f.now);
    s.run(
      "INSERT INTO project_runs(root,state,config,updated) VALUES(?,'working','{}',?)",
      projRoot,
      f.now,
    );
    s.run(
      "INSERT INTO project_steps(root,round,role,bot,edge,state,attempt) VALUES(?,1,'A',?,?,'active',1)",
      projRoot,
      botB,
      edgeSolo,
    );
    assertRoutesMatch(s, "project active shows projectId");
    s.run("UPDATE project_runs SET state='completed' WHERE root=?", projRoot);
    assertRoutesMatch(s, "project completed hides edge");
    s.run("UPDATE project_runs SET state='working' WHERE root=?", projRoot);
    assertRoutesMatch(s, "project reopened restores edge");
    s.run("DELETE FROM project_steps WHERE root=?", projRoot);
    s.run("DELETE FROM project_runs WHERE root=?", projRoot);
    assertRoutesMatch(s, "project deleted");

    // Rollback inside s.tx AFTER reading routeViews inside the tx must not taint cache.
    NodeAssert.throws(() =>
      s.tx(() => {
        s.run("UPDATE job_runs SET status='running' WHERE job_id=?", jobA1);
        assertRoutesMatch(s, "inside uncommitted s.tx");
        throw new Error("rollback");
      }),
    );
    assertRoutesMatch(s, "after s.tx rollback");

    // Raw BEGIN/ROLLBACK bypassing s.tx must not taint cache.
    s.db.exec("BEGIN");
    s.db.prepare("UPDATE job_runs SET status='running' WHERE job_id=?").run(jobA1);
    assertRoutesMatch(s, "inside raw BEGIN");
    s.db.exec("ROLLBACK");
    assertRoutesMatch(s, "after raw ROLLBACK");

    // SAVEPOINT rollback after reading routeViews must not taint cache.
    s.db.exec("BEGIN");
    s.db.exec("SAVEPOINT sp1");
    s.db.prepare("UPDATE job_runs SET status='needs_verification' WHERE job_id=?").run(jobB2);
    assertRoutesMatch(s, "inside SAVEPOINT");
    s.db.exec("ROLLBACK TO sp1");
    s.db.exec("RELEASE sp1");
    s.db.exec("COMMIT");
    assertRoutesMatch(s, "after SAVEPOINT rollback");

    // Deleting a job_runs row cascades card_attempts (BEFORE DELETE trigger handles it).
    s.run("DELETE FROM card_attempts WHERE job_id=?", jobS2);
    s.run("DELETE FROM job_runs WHERE job_id=?", jobS2);
    assertRoutesMatch(s, "after deleting attempt and job");
    s.run("DELETE FROM job_runs WHERE job_id=?", jobS2Retry);
    assertRoutesMatch(s, "after cascading delete from job_runs");

    // Disabling an edge hides it; peer connection update invalidates via PRAGMA data_version.
    s.run("UPDATE card_edges SET enabled=0 WHERE edge_id=?", edgeSharedB);
    assertRoutesMatch(s, "after disabling edge");

    const peer = new BotStore(f.home, () => f.now);
    try {
      peer.run("UPDATE job_runs SET status='running' WHERE job_id=?", jobA1);
      assertRoutesMatch(s, "after cross-connection commit");
    } finally {
      peer.db.close();
    }

    // Deleting a task_cards row cascades card_edges cleanly.
    s.run("DELETE FROM form_deliveries WHERE target_id=?", soloCard);
    s.run("DELETE FROM task_cards WHERE card_id=?", soloCard);
    assertRoutesMatch(s, "after deleting task card");
  },
);

NodeTest.test(
  "routeViews stays bounded and uses index-backed active plan on heavy history",
  (t) => {
    const f = fixture(t);
    const e = f.engine();
    const s = e.s;
    const bots = [f.botId];
    for (let i = 1; i < 6; i++)
      bots.push(e.configure({ ...settings, slug: "perf-b-" + i, name: "轨" + i }));

    const insertCard = s.db.prepare(
      "INSERT INTO task_cards(card_id,bot_id,label,instruction,revision,next_round,short_id,position) VALUES(?,?,?,'',1,0,?,?)",
    );
    const insertEdge = s.db.prepare(
      "INSERT INTO card_edges(edge_id,source_id,target_id,mode,enabled,revision,auto_submit,source_gen,target_gen) VALUES(?,?,?,'manual',1,1,0,1,1)",
    );

    const sources = [];
    const targets = [];
    const edges = [];
    const hotJobs = [];
    s.tx(() => {
      for (let i = 0; i < 40; i++) {
        const srcBot = bots[i % bots.length];
        const dstBot = bots[(i + 1) % bots.length];
        const srcId = uuid();
        const dstId = uuid();
        insertCard.run(srcId, srcBot, `S-${i}`, i + 1, i + 1);
        insertCard.run(dstId, dstBot, `T-${i}`, i + 100, i + 100);
        const srcJob = insertJob(s, srcBot, "completed", f.now);
        bindAttempt(s, srcId, srcJob, 0, 1);
        const edgeId = uuid();
        insertEdge.run(edgeId, srcId, dstId);
        sources.push(srcId);
        targets.push(dstId);
        edges.push(edgeId);

        const rounds = i === 0 ? 120 : 10;
        for (let r = 1; r <= rounds; r++) {
          const sub = insertSubmission(s, srcJob, f.now);
          insertDelivery(s, {
            submissionId: sub,
            edgeId,
            targetId: dstId,
            state: "accepted",
            roundNo: r,
          });
          const j = insertJob(s, dstBot, "completed", f.now);
          bindAttempt(s, dstId, j, r, 1);
          if (i === 0 && r === 1) hotJobs.push(j);
        }
      }
    });

    assertRoutesMatch(s, "initial heavy graph");
    NodeAssert.equal(s.get("SELECT count(*) n FROM temp.__sine_route_dirty").n, 0);

    // Repeated events on one edge keep temp dirty set bounded by distinct edge count (1), never event count.
    for (let i = 0; i < 60; i++) {
      s.run(
        "UPDATE job_runs SET status=? WHERE job_id=?",
        i % 2 === 0 ? "running" : "completed",
        hotJobs[0],
      );
    }
    NodeAssert.equal(s.get("SELECT count(*) n FROM temp.__sine_route_dirty").n, 1);
    assertRoutesMatch(s, "after 60 repeated updates on hot edge");
    NodeAssert.equal(s.get("SELECT count(*) n FROM temp.__sine_route_dirty").n, 0);

    // Verify global active query plan uses idx_job_runs_status_updated and unique/PK seeks.
    const plan = s.all(
      `EXPLAIN QUERY PLAN SELECT d.edge_id edgeId,j.status status
       FROM job_runs j
       CROSS JOIN card_attempts a ON a.job_id=j.job_id
       CROSS JOIN form_deliveries d ON d.target_id=a.card_id AND d.round_no=a.round_no
       WHERE j.status IN ('running','needs_verification','needs_approval','queued')`,
    );
    const details = plan.map((row) => String(row.detail)).join("\n");
    NodeAssert.match(details, /idx_job_runs_status_updated/u);
    NodeAssert.doesNotMatch(details, /SCAN (?:job_runs|card_attempts|form_deliveries)\b/u);
  },
);

NodeTest.test(
  "moveTask avoids loading all historical attempts and preserves exact order including harness groups and restart",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const s = e.s;
    const botId = f.botId;

    const first = sendTurn(e, { botId, generation: 1, previous: "", key: uuid(), prompt: "首卡" });
    await approveLive(e, first);
    const receiver = createReceiver(s, botId, "多轮卡", "");
    const receiverJobs = [];
    for (let r = 1; r <= 60; r++) {
      const j = insertJob(s, botId, "completed", f.now + r);
      bindAttempt(s, receiver, j, r, 1);
      receiverJobs.push(j);
    }
    const trial = startTrial(e, {
      key: uuid(),
      botId,
      generation: 1,
      once: true,
      draft: "- 发布\n- 发布",
    });
    await Promise.all(e.active.values());
    const last = sendTurn(e, { botId, generation: 1, previous: "", key: uuid(), prompt: "尾卡" });
    const group = e.snapshot().trials.find((entry) => entry.id === trial);
    const allGroup = [group.rootJobId, group.refJobId, ...group.candidateIds];

    const initial = trackPage(e, { botId, limit: 64 });
    NodeAssert.deepEqual(ids(initial), [first, receiver, ...allGroup, last]);

    // Guard against full-track card_attempts scan inside moveTask.
    const seenAllSql = [];
    const seenGetSql = [];
    const origAll = s.all.bind(s);
    const origGet = s.get.bind(s);
    s.all = (sql, ...args) => {
      seenAllSql.push(sql);
      return origAll(sql, ...args);
    };
    s.get = (sql, ...args) => {
      seenGetSql.push(sql);
      return origGet(sql, ...args);
    };
    let rev;
    try {
      // Move receiver card using an old historical attempt jobId (round 1).
      rev = moveTask(e, {
        botId,
        jobId: receiverJobs[0],
        beforeId: first,
        revision: initial.revision,
      }).revision;
    } finally {
      s.all = origAll;
      s.get = origGet;
    }
    NodeAssert.ok(
      !seenAllSql.some((sql) => /FROM card_attempts a\s+JOIN task_cards c/iu.test(sql)),
      "moveTask must not load all historical attempts for the bot track",
    );
    NodeAssert.ok(
      seenGetSql
        .filter((sql) => /FROM card_attempts a\s+JOIN task_cards c/iu.test(sql))
        .every((sql) => /a\.job_id\s*=\s*\?/iu.test(sql)),
      "card_attempts lookups in moveTask must be keyed by job_id",
    );
    NodeAssert.deepEqual(ids(trackPage(e, { botId, limit: 64 })), [
      receiver,
      first,
      ...allGroup,
      last,
    ]);

    // Reject harness child move, self move, and stale revision.
    NodeAssert.throws(() =>
      moveTask(e, { botId, jobId: group.refJobId, beforeId: first, revision: rev }),
    );
    NodeAssert.throws(() =>
      moveTask(e, { botId, jobId: receiverJobs[0], beforeId: receiver, revision: rev }),
    );
    NodeAssert.throws(() =>
      moveTask(e, { botId, jobId: last, beforeId: first, revision: initial.revision }),
    );

    // Move harness group before receiver and move last card to the front.
    const rev2 = moveTask(e, {
      botId,
      jobId: group.rootJobId,
      beforeId: receiver,
      revision: rev,
    }).revision;
    const rev3 = moveTask(e, {
      botId,
      jobId: last,
      beforeId: group.rootJobId,
      revision: rev2,
    }).revision;
    const expectedOrder = [last, ...allGroup, receiver, first];
    NodeAssert.deepEqual(ids(trackPage(e, { botId, limit: 64 })), expectedOrder);

    await f.restart();
    const replayed = trackPage(f.engine(), { botId, limit: 64 });
    NodeAssert.equal(replayed.revision, rev3);
    NodeAssert.deepEqual(ids(replayed), expectedOrder);
  },
);
