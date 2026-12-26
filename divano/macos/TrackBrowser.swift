import Foundation

struct TrackBrowser {
  static let pageLimit = 32
  private static let liveStatuses: Set<String> = ["running", "queued", "needs_approval", "needs_verification"]
  struct Lane {
    var revision: Int?, requestedRevision: Int?
    var order = [String](), afterId = "", requestedAfter = "", requestedAnchor = ""
    var orderSet = Set<String>(), deferred = Set<String>(), pending = Set<String>(), displaySet = Set<String>()
    var cache = [String: SineItem](), display = [SineItem]()
    var loaded = false, stale = false, loading = false, anchored = false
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
    let missing = liveJobs.filter { !lane.orderSet.contains($0.id) && !lane.deferred.contains($0.id) }
    for job in missing.sorted(by: stableLess) where lane.orderSet.insert(job.id).inserted { lane.order.append(job.id) }
  }
  static func liveMap(_ list: [SineItem]) -> [String: SineItem] {
    Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
  }
}

@MainActor extension BotSlice {
  var matches: [SineItem] { browser.matches }
  func lane(_ botId: String) -> [SineItem] {
    guard let entry = browser.lanes[botId] else { return [] }
    guard !target.isEmpty, !entry.displaySet.contains(target), let extra = selectedItem(for: botId) else { return entry.display }
    return entry.display + [extra]
  }
  func loadTrack(_ model: SineSession, _ botId: String, more: Bool = false) {
    guard !botId.isEmpty, model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate, !model.isAuthorizingOrConfirming else { return }
    var entry = browser.lanes[botId] ?? TrackBrowser.Lane()
    let rev = snapshotRevision(botId) ?? entry.revision
    var fields: DeskObject = ["botId": botId, "limit": TrackBrowser.pageLimit]
    if let rev { fields["revision"] = rev }
    let after: String, anchor: String
    if more {
      guard entry.loaded, !entry.stale, !entry.loading, !entry.afterId.isEmpty else { return }
      after = entry.afterId; anchor = ""; fields["afterId"] = after
    } else {
      after = ""
      let needAnchor = !target.isEmpty && selectedItem(for: botId) != nil && (!entry.displaySet.contains(target) || (entry.stale && entry.anchored))
      anchor = needAnchor ? target : ""
      if !anchor.isEmpty { fields["anchorId"] = anchor }
      if entry.loading && entry.requestedAfter.isEmpty && entry.requestedRevision == rev && entry.requestedAnchor == anchor { return }
      entry.pending = Set(jobs.lazy.filter { $0["botId"] == botId }.map(\.id))
    }
    entry.loading = true; entry.requestedRevision = rev; entry.requestedAfter = after; entry.requestedAnchor = anchor
    browser.lanes[botId] = entry
    send(model, "workbench.track", fields)
  }
  func moveTask(_ model: SineSession, _ botId: String, _ jobId: String, _ beforeId: String?) {
    guard !botId.isEmpty, !jobId.isEmpty, beforeId != jobId, let rev = snapshotRevision(botId) ?? browser.lanes[botId]?.revision else { return }
    var fields: DeskObject = ["botId": botId, "jobId": jobId, "revision": rev, "beforeId": NSNull()]
    if let beforeId, !beforeId.isEmpty { fields["beforeId"] = beforeId }
    send(model, "workbench.move", fields)
  }
  func searchTracks(_ model: SineSession, _ text: String) {
    let q = text.trimmed
    if q.isEmpty {
      if !browser.query.isEmpty || !browser.matches.isEmpty || browser.searching { browser.query = ""; browser.matches = []; browser.searching = false }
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
      browser.lanes[id]?.requestedRevision == (fields["revision"] as? NSNumber)?.intValue { browser.lanes[id]?.loading = false }
    else if operation == "workbench.search", (fields["query"] as? String ?? "").trimmed == browser.query { browser.searching = false }
  }
  func acceptPage(_ data: SineItem, fields: DeskObject) {
    guard let botId = fields["botId"] as? String, !botId.isEmpty else { return }
    let track = data.child("track")
    guard track.raw["jobs"] is [DeskObject] else { return }
    let pageJobs = track.items("jobs")
    guard pageJobs.allSatisfy({ $0["botId"] == botId }) else { return }
    let rev = track.count("revision"), afterId = track["afterId"]
    let reqAfter = fields["afterId"] as? String ?? "", reqAnchor = fields["anchorId"] as? String ?? ""
    let reqRev = (fields["revision"] as? NSNumber)?.intValue, liveRev = snapshotRevision(botId)
    var entry = browser.lanes[botId] ?? TrackBrowser.Lane()
    if entry.loading && reqAfter == entry.requestedAfter && reqAnchor != entry.requestedAnchor { return }
    let liveJobs = jobs.filter { $0["botId"] == botId }, liveById = TrackBrowser.liveMap(liveJobs)
    if !reqAfter.isEmpty {
      guard entry.loaded, reqAfter == entry.afterId else { return }
      if entry.revision != rev || (reqRev != nil && reqRev != rev) || (liveRev != nil && rev != liveRev) {
        entry.stale = true
        if reqRev == entry.requestedRevision { entry.loading = false }
        browser.lanes[botId] = entry; return
      }
      for job in pageJobs {
        entry.cache[job.id] = liveById[job.id] ?? job; entry.deferred.remove(job.id)
        if entry.orderSet.insert(job.id).inserted { entry.order.append(job.id) }
      }
    } else {
      if let liveRev, rev < liveRev {
        entry.stale = true
        if reqRev == entry.requestedRevision { entry.loading = false }
        browser.lanes[botId] = entry; return
      }
      entry.order = []; entry.orderSet = []; entry.cache = [:]
      for job in pageJobs {
        entry.cache[job.id] = liveById[job.id] ?? job
        if entry.orderSet.insert(job.id).inserted { entry.order.append(job.id) }
      }
      entry.revision = rev; entry.anchored = !reqAnchor.isEmpty; entry.loaded = true
      entry.stale = liveRev != nil && rev != liveRev
      entry.deferred = (afterId.isEmpty || !reqAnchor.isEmpty) ? [] : entry.pending.subtracting(entry.orderSet)
      entry.pending.removeAll()
    }
    entry.afterId = afterId
    if reqRev == entry.requestedRevision && reqAfter == entry.requestedAfter { entry.loading = false }
    for job in liveJobs { entry.cache[job.id] = job }
    TrackBrowser.appendMissing(&entry, liveJobs: liveJobs)
    TrackBrowser.rebuild(&entry, liveById: liveById)
    browser.lanes[botId] = entry
  }
  func refreshTracks(_ model: SineSession, reset: Bool) {
    if reset { browser.reset() }
    let grouped = Dictionary(grouping: jobs, by: { $0["botId"] })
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
        entry.stale = true; entry.revision = liveRev; entry.afterId = ""; entry.deferred.removeAll()
        if !entry.loading || entry.requestedRevision != liveRev { reloadIds.append(botId) }
      } else if !entry.loaded, let liveRev { entry.revision = liveRev }
      for job in liveJobs { entry.cache[job.id] = job }
      TrackBrowser.appendMissing(&entry, liveJobs: liveJobs)
      TrackBrowser.rebuild(&entry, liveById: liveById)
      browser.lanes[botId] = entry
    }
    if reset, !selectedBot.isEmpty, keep.contains(selectedBot) { reloadIds.append(selectedBot) }
    for botId in reloadIds { loadTrack(model, botId) }
  }
  private func snapshotRevision(_ botId: String) -> Int? {
    guard let bot = bots.first(where: { $0.id == botId }), let num = bot.raw["orderRevision"] as? NSNumber else { return nil }
    return num.intValue
  }
  private func selectedItem(for botId: String) -> SineItem? {
    guard botId == selectedBot, !target.isEmpty else { return nil }
    let item = jobs.first(where: { $0.id == target }) ?? detail?.child("job")
    return item?.id == target && item?["botId"] == botId ? item : nil
  }
}
