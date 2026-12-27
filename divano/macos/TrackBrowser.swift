import Foundation

struct TrackBrowser {
  static let pageLimit = 32
  private static let liveStatuses: Set<String> = ["running", "queued", "needs_approval", "needs_verification"]
  struct Lane {
    var revision: Int?, requestedRevision: Int?, failedRevision: Int?
    var order = [String](), afterId = "", requestedAfter = ""
    var orderSet = Set<String>(), displaySet = Set<String>()
    var cache = [String: SineItem](), display = [SineItem]()
    var loaded = false, stale = false, loading = false
    var loadFailed = false, pageFailed = false
    var offPage = 0
    var canMove: Bool {
      loaded && !loading && !stale && !pageFailed && !loadFailed && displaySet == orderSet
    }
  }
  var lanes = [String: Lane](), matches = [SineItem]()
  var query = "", searching = false
  mutating func reset() { lanes = [:]; matches = []; query = ""; searching = false }
  static func shortNumber(_ job: SineItem) -> Int {
    guard let dash = job["shortId"].lastIndex(of: "-") else { return 0 }
    return Int(job["shortId"][job["shortId"].index(after: dash)...]) ?? 0
  }
  static func stableLess(_ a: SineItem, _ b: SineItem) -> Bool {
    let x = shortNumber(a), y = shortNumber(b)
    return x == y ? a.id < b.id : x < y
  }
  static func rebuild(_ lane: inout Lane, liveById: [String: SineItem]) {
    var rows = [SineItem](), seen = Set<String>()
    rows.reserveCapacity(lane.order.count)
    for id in lane.order where seen.insert(id).inserted {
      if let live = liveById[id] { rows.append(live) }
      else if let old = lane.cache[id], !liveStatuses.contains(old["status"]) { rows.append(old) }
    }
    lane.display = rows
    lane.displaySet = Set(rows.map(\.id))
  }
  static func appendMissing(_ lane: inout Lane, liveJobs: [SineItem]) {
    let missing = liveJobs.filter { !lane.orderSet.contains($0.id) }
    lane.offPage = missing.count
    guard !lane.loaded || (!lane.stale && !lane.loading && lane.afterId.isEmpty) else { return }
    lane.offPage = 0
    for job in missing.sorted(by: stableLess) where lane.orderSet.insert(job.id).inserted { lane.order.append(job.id) }
  }
  static func liveMap(_ list: [SineItem]) -> [String: SineItem] {
    Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
  }
}

@MainActor extension BotSlice {
  var matches: [SineItem] { browser.matches }
  func lane(_ botId: String) -> [SineItem] {
    browser.lanes[botId]?.display ?? []
  }
  private var trackJobs: [SineItem] {
    jobs.compactMap { job in
      guard !job["cardId"].isEmpty else { return job }
      guard job["cardLatest"] == job.id else { return nil }
      var fields=job.raw
      fields["id"]=job["cardId"]
      fields["latestJobId"]=job.id
      fields["shortId"]=job["cardShort"]
      if !job["cardName"].isEmpty { fields["name"]=job["cardName"] }
      return SineItem(fields)
    }
  }
  func loadTrack(_ model: SineSession, _ botId: String, more: Bool = false, anchor: String = "") {
    guard !botId.isEmpty, model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate, !model.isAuthorizingOrConfirming else { return }
    var entry = browser.lanes[botId] ?? TrackBrowser.Lane()
    let rev = snapshotRevision(botId) ?? entry.revision
    var fields: DeskObject = ["botId": botId, "limit": TrackBrowser.pageLimit]
    if let rev { fields["revision"] = rev }
    if !anchor.isEmpty { fields["anchorId"] = anchor }
    let after: String
    if more {
      guard entry.loaded, !entry.stale, !entry.loading, !entry.afterId.isEmpty else { return }
      after = entry.afterId; fields["afterId"] = after
      entry.pageFailed = false
    } else {
      after = ""
      // Always rebuild the prefix. A forward-only window starting at the
      // selected ID has no cursor for returning to earlier items.
      if anchor.isEmpty && entry.loading && entry.requestedAfter.isEmpty && entry.requestedRevision == rev { return }
      entry.loadFailed = false; entry.failedRevision = nil; entry.pageFailed = false
    }
    entry.loading = true; entry.requestedRevision = rev; entry.requestedAfter = after
    browser.lanes[botId] = entry
    fields["priority"] = selectedBot == botId
    send(model, "workbench.track", fields)
  }
  func moveTask(_ model: SineSession, _ botId: String, _ jobId: String, _ beforeId: String?) {
    guard let lane = browser.lanes[botId], lane.canMove, lane.displaySet.contains(jobId), beforeId.map(lane.displaySet.contains) ?? true, beforeId != jobId, let rev = snapshotRevision(botId) ?? browser.lanes[botId]?.revision else { return }
    var fields: DeskObject = ["botId": botId, "jobId": jobId, "revision": rev, "beforeId": NSNull()]
    if let beforeId, !beforeId.isEmpty { fields["beforeId"] = beforeId }
    send(model, "workbench.move", fields)
  }
  func searchTracks(_ model: SineSession, _ text: String) {
    let q = text.trimmed
    if q.isEmpty {
      if !browser.query.isEmpty || !browser.matches.isEmpty || browser.searching { browser.query = ""; browser.matches = []; browser.searching = false }
      revealSelected(model, selectedBot)
      return
    }
    if q == browser.query && browser.searching { return }
    browser.query = q; browser.matches = []
    guard model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate, !model.isAuthorizingOrConfirming else { browser.searching = false; return }
    browser.searching = true
    send(model, "workbench.search", ["query": q])
  }
  func acceptSearch(_ data: SineItem, fields: DeskObject) {
    let q = (fields["query"] as? String ?? "").trimmed
    guard !q.isEmpty, q == browser.query else { return }
    browser.searching = false
    browser.matches = data.items("matches")
  }
  func clearRead(_ operation: String, fields: DeskObject) {
    if operation == "workbench.track", let id = fields["botId"] as? String,
      var entry = browser.lanes[id]
    {
      let reqRev = (fields["revision"] as? NSNumber)?.intValue
      let reqAfter = fields["afterId"] as? String ?? ""
      guard Self.matchesRequest(entry, rev: reqRev, after: reqAfter) else { return }
      entry.loading = false
      if !reqAfter.isEmpty {
        entry.pageFailed = true
      } else {
        entry.loadFailed = true
        entry.failedRevision = reqRev
      }
      browser.lanes[id] = entry
    } else if operation == "workbench.search", (fields["query"] as? String ?? "").trimmed == browser.query {
      browser.searching = false
    }
  }
  func acceptPage(_ data: SineItem, fields: DeskObject, model: SineSession) {
    guard let botId = fields["botId"] as? String, !botId.isEmpty else { return }
    let track = data.child("track")
    guard track.raw["jobs"] is [DeskObject] else { clearRead("workbench.track", fields: fields); return }
    let pageJobs = track.items("jobs")
    guard pageJobs.allSatisfy({ $0["botId"] == botId && !$0.id.isEmpty }) else { clearRead("workbench.track", fields: fields); return }
    let rev = track.count("revision"), afterId = track["afterId"]
    let reqAfter = fields["afterId"] as? String ?? ""
    let reqRev = (fields["revision"] as? NSNumber)?.intValue, liveRev = snapshotRevision(botId)
    var entry = browser.lanes[botId] ?? TrackBrowser.Lane()
    guard entry.loading, Self.matchesRequest(entry, rev: reqRev, after: reqAfter) else { return }
    let liveJobs = trackJobs.filter { $0["botId"] == botId }, liveById = TrackBrowser.liveMap(liveJobs)
    if !reqAfter.isEmpty {
      guard entry.loaded, reqAfter == entry.afterId else { return }
      if entry.revision != rev || (reqRev != nil && reqRev != rev) || (liveRev != nil && rev != liveRev) {
        entry.stale = true; entry.afterId = ""
        entry.loadFailed = true; entry.failedRevision = reqRev
        entry.loading = false
        browser.lanes[botId] = entry; return
      }
      if !afterId.isEmpty && (entry.orderSet.contains(afterId) || afterId != pageJobs.last?.id) {
        entry.pageFailed = true
        entry.loading = false
        browser.lanes[botId] = entry; return
      }
      for job in pageJobs {
        entry.cache[job.id] = liveById[job.id] ?? job
        if entry.orderSet.insert(job.id).inserted { entry.order.append(job.id) }
      }
      entry.pageFailed = false
    } else {
      if liveRev.map({ $0 != rev }) == true || (entry.loaded && rev < (entry.revision ?? 0)) {
        entry.stale = true; entry.loadFailed = true; entry.failedRevision = reqRev
        entry.loading = false
        browser.lanes[botId] = entry; return
      }
      entry.order = []; entry.orderSet = []; entry.cache = [:]
      for job in pageJobs {
        entry.cache[job.id] = liveById[job.id] ?? job
        if entry.orderSet.insert(job.id).inserted { entry.order.append(job.id) }
      }
      entry.revision = rev; entry.loaded = true
      entry.stale = liveRev != nil && rev != liveRev
      entry.loadFailed = false; entry.pageFailed = false; entry.failedRevision = nil
    }
    entry.afterId = afterId
    entry.loading = false
    for job in liveJobs { entry.cache[job.id] = job }
    TrackBrowser.appendMissing(&entry, liveJobs: liveJobs)
    TrackBrowser.rebuild(&entry, liveById: liveById)
    browser.lanes[botId] = entry
    revealSelected(model, botId)
  }

  func revealSelected(_ model: SineSession, _ botId: String) {
    guard selectedBot == botId, browser.query.isEmpty, !target.isEmpty,
      let lane = browser.lanes[botId], !lane.loading, !lane.pageFailed, !lane.loadFailed,
      !lane.orderSet.contains(target), !lane.afterId.isEmpty else { return }
    loadTrack(model, botId, more:true)
  }

  func refreshTracks(_ model: SineSession, reset: Bool) {
    if reset { browser.reset() }
    let grouped = Dictionary(grouping: trackJobs, by: { $0["botId"] })
    let revisions = Dictionary(bots.compactMap { bot -> (String, Int)? in
      guard let num = bot.raw["orderRevision"] as? NSNumber else { return nil }
      return (bot.id, num.intValue)
    }, uniquingKeysWith: { _, latest in latest })
    let keep = Set(bots.map(\.id)).union(grouped.keys)
    let targetBot = !target.isEmpty ? (jobs.first { $0.id == target } ?? detail?.child("job"))?["botId"] : nil
    browser.lanes = browser.lanes.filter { keep.contains($0.key) || $0.key == targetBot }
    var reloadIds = [String]()
    for botId in keep {
      let liveJobs = grouped[botId] ?? [], liveById = TrackBrowser.liveMap(liveJobs), liveRev = revisions[botId]
      var entry = browser.lanes[botId] ?? TrackBrowser.Lane()
      if entry.loaded, let liveRev, entry.revision != liveRev {
        entry.stale = true; entry.afterId = ""
        if entry.failedRevision != liveRev {
          entry.loadFailed = false; entry.pageFailed = false; entry.failedRevision = nil
          if !entry.loading || entry.requestedRevision != liveRev { reloadIds.append(botId) }
        }
      } else if !entry.loaded, let liveRev {
        if entry.failedRevision != liveRev {
          entry.loadFailed = false; entry.failedRevision = nil
        }
        entry.revision = liveRev
      }
      for job in liveJobs { entry.cache[job.id] = job }
      TrackBrowser.appendMissing(&entry, liveJobs: liveJobs)
      TrackBrowser.rebuild(&entry, liveById: liveById)
      browser.lanes[botId] = entry
    }
    if reset, !selectedBot.isEmpty, keep.contains(selectedBot) { reloadIds.append(selectedBot) }
    for botId in reloadIds { loadTrack(model, botId) }
  }
  private static func matchesRequest(
    _ entry: TrackBrowser.Lane, rev: Int?, after: String
  ) -> Bool {
    entry.requestedRevision == rev && entry.requestedAfter == after
  }
  private func snapshotRevision(_ botId: String) -> Int? {
    guard let bot = bots.first(where: { $0.id == botId }), let num = bot.raw["orderRevision"] as? NSNumber else { return nil }
    return num.intValue
  }
}
