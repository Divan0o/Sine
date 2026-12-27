import Foundation

struct TrackBrowser {
  static let pageLimit = 32
  private static let liveStatuses: Set<String> = ["running", "queued", "needs_approval", "needs_verification"]
  struct Lane {
    var revision: Int?, requestedRevision: Int?, failedRevision: Int?
    var order = [String](), afterId = "", requestedAfter = ""
    var anchorId = "", requestedAnchor = ""
    var anchorOrder = [String](), anchorOrderSet = Set<String>(), anchorAfterId = ""
    var orderSet = Set<String>(), displaySet = Set<String>()
    var cache = [String: SineItem](), display = [SineItem]()
    var loaded = false, stale = false, loading = false
    var loadFailed = false, pageFailed = false
    var anchorFailed = false, failedAnchor = ""
    var offPage = 0
    var hasAnchorGap: Bool {
      !anchorOrder.isEmpty
    }
    var canMove: Bool {
      loaded && !loading && !stale && !pageFailed && !loadFailed && !hasAnchorGap && displaySet == orderSet
    }
    mutating func clearRequest() {
      loading = false
      requestedRevision = nil
      requestedAfter = ""
      requestedAnchor = ""
    }
    mutating func clearAnchorWindow() {
      anchorId = ""
      anchorOrder = []
      anchorOrderSet = []
      anchorAfterId = ""
    }
  }
  enum PageOutcome {
    case ignored
    case none
    case reveal
    case reloadPrefix
  }
  var lanes = [String: Lane](), matches = [SineItem]()
  var query = "", searching = false
  mutating func reset() { lanes = [:]; matches = []; query = ""; searching = false }
  static func strictInt(_ raw: Any?) -> Int? {
    guard let num = raw as? NSNumber,
      CFGetTypeID(num) != CFBooleanGetTypeID(),
      num.doubleValue.isFinite,
      num.doubleValue == Double(num.intValue)
    else { return nil }
    return num.intValue
  }
  static func shortNumber(_ job: SineItem) -> Int {
    guard let dash = job["shortId"].lastIndex(of: "-") else { return 0 }
    return Int(job["shortId"][job["shortId"].index(after: dash)...]) ?? 0
  }
  static func stableLess(_ a: SineItem, _ b: SineItem) -> Bool {
    let x = shortNumber(a), y = shortNumber(b)
    return x == y ? a.id < b.id : x < y
  }
  static func matchesRequest(_ entry: Lane, rev: Int?, after: String, anchor: String = "") -> Bool {
    entry.requestedRevision == rev && entry.requestedAfter == after && entry.requestedAnchor == anchor
  }
  static func bridgeAnchor(_ lane: inout Lane) {
    guard !lane.anchorOrder.isEmpty, lane.loaded, !lane.stale else { return }
    // Case 1: The contiguous prefix already covers the entire anchor window.
    if let anchorLast = lane.anchorOrder.last, lane.orderSet.contains(anchorLast) {
      if lane.anchorOrder.allSatisfy({ lane.orderSet.contains($0) }) {
        lane.clearAnchorWindow()
      }
      return
    }
    // Case 2: The contiguous prefix ends inside the same-revision anchor window.
    guard !lane.afterId.isEmpty,
      let prefixLast = lane.order.last,
      let joinIdx = lane.anchorOrder.firstIndex(of: prefixLast)
    else { return }
    for id in lane.anchorOrder[...joinIdx] where !lane.orderSet.contains(id) {
      return
    }
    if !lane.anchorAfterId.isEmpty
      && (lane.anchorAfterId != lane.anchorOrder.last || lane.orderSet.contains(lane.anchorAfterId))
    {
      return
    }
    for id in lane.anchorOrder[(joinIdx + 1)...] where lane.orderSet.insert(id).inserted {
      lane.order.append(id)
    }
    lane.afterId = lane.anchorAfterId
    lane.clearAnchorWindow()
  }
  static func rebuild(_ lane: inout Lane, liveById: [String: SineItem]) {
    var rows = [SineItem](), seen = Set<String>()
    let capacity = lane.order.count + lane.anchorOrder.count
    rows.reserveCapacity(capacity)
    seen.reserveCapacity(capacity)
    for id in lane.order where seen.insert(id).inserted {
      if let live = liveById[id] { rows.append(live) }
      else if let old = lane.cache[id], !liveStatuses.contains(old["status"]) { rows.append(old) }
    }
    if !lane.anchorOrder.isEmpty {
      for id in lane.anchorOrder where seen.insert(id).inserted {
        if let live = liveById[id] { rows.append(live) }
        else if let old = lane.cache[id], !liveStatuses.contains(old["status"]) { rows.append(old) }
      }
    }
    lane.display = rows
    if seen.count == rows.count {
      lane.displaySet = seen
    } else {
      var shown = Set<String>()
      shown.reserveCapacity(rows.count)
      for row in rows { shown.insert(row.id) }
      lane.displaySet = shown
    }
  }
  static func appendMissing(_ lane: inout Lane, liveJobs: [SineItem]) {
    guard !liveJobs.isEmpty else {
      lane.offPage = 0
      return
    }
    let canAppend = !lane.loaded || (!lane.stale && !lane.loading && lane.afterId.isEmpty && !lane.hasAnchorGap)
    if !canAppend {
      var missingCount = 0
      for job in liveJobs where !lane.orderSet.contains(job.id) && !lane.anchorOrderSet.contains(job.id) {
        missingCount += 1
      }
      lane.offPage = missingCount
      return
    }
    var missing = [SineItem]()
    for job in liveJobs where !lane.orderSet.contains(job.id) && !lane.anchorOrderSet.contains(job.id) {
      missing.append(job)
    }
    lane.offPage = 0
    if missing.isEmpty { return }
    if missing.count > 1 { missing.sort(by: stableLess) }
    for job in missing where lane.orderSet.insert(job.id).inserted { lane.order.append(job.id) }
  }
  mutating func beginLoad(botId: String, rev: Int?, after: String, anchor: String, more: Bool) {
    lanes[botId, default: Lane()].withLoadStart(rev: rev, after: after, anchor: anchor, more: more)
  }
  mutating func failTrack(botId: String, rev: Int?, after: String, anchor: String) {
    guard let existing = lanes[botId],
      existing.loading,
      Self.matchesRequest(existing, rev: rev, after: after, anchor: anchor)
    else { return }
    lanes[botId]?.applyFailure(rev: rev, after: after, anchor: anchor)
  }
  mutating func applyPage(
    botId: String,
    pageJobs: [SineItem],
    rev: Int,
    afterId: String,
    reqRev: Int?,
    reqAfter: String,
    reqAnchor: String,
    liveRev: Int?,
    liveJobs: [SineItem],
    liveById: [String: SineItem]
  ) -> PageOutcome {
    guard let existing = lanes[botId],
      existing.loading,
      Self.matchesRequest(existing, rev: reqRev, after: reqAfter, anchor: reqAnchor)
    else { return .ignored }
    return lanes[botId]!.applyPage(
      pageJobs: pageJobs,
      rev: rev,
      afterId: afterId,
      reqRev: reqRev,
      reqAfter: reqAfter,
      reqAnchor: reqAnchor,
      liveRev: liveRev,
      liveJobs: liveJobs,
      liveById: liveById
    )
  }
  mutating func refresh(
    keep: Set<String>,
    targetBot: String?,
    grouped: [String: [SineItem]],
    liveMaps: [String: [String: SineItem]],
    revisions: [String: Int]
  ) -> [String] {
    let staleKeys = lanes.keys.filter { !keep.contains($0) && $0 != targetBot }
    for key in staleKeys { lanes.removeValue(forKey: key) }
    var reloadIds = [String]()
    for botId in keep {
      let liveJobs = grouped[botId] ?? []
      let liveById = liveMaps[botId] ?? [:]
      let liveRev = revisions[botId]
      if lanes[botId, default: Lane()].applyRefresh(liveRev: liveRev, liveJobs: liveJobs, liveById: liveById) {
        reloadIds.append(botId)
      }
    }
    return reloadIds
  }
}

private extension TrackBrowser.Lane {
  mutating func withLoadStart(rev: Int?, after: String, anchor: String, more: Bool) {
    if more {
      pageFailed = false
    } else if !anchor.isEmpty {
      anchorFailed = false
      failedAnchor = ""
    } else {
      loadFailed = false
      failedRevision = nil
      pageFailed = false
    }
    loading = true
    requestedRevision = rev
    requestedAfter = after
    requestedAnchor = anchor
  }
  mutating func applyFailure(rev: Int?, after: String, anchor: String) {
    clearRequest()
    if !after.isEmpty {
      pageFailed = true
    } else if !anchor.isEmpty {
      anchorFailed = true
      failedAnchor = anchor
    } else {
      loadFailed = true
      failedRevision = rev
    }
  }
  mutating func applyPage(
    pageJobs: [SineItem],
    rev: Int,
    afterId: String,
    reqRev: Int?,
    reqAfter: String,
    reqAnchor: String,
    liveRev: Int?,
    liveJobs: [SineItem],
    liveById: [String: SineItem]
  ) -> TrackBrowser.PageOutcome {
    if !reqAfter.isEmpty {
      guard loaded, reqAfter == self.afterId else {
        clearRequest()
        pageFailed = false
        return .none
      }
      if revision != rev || (reqRev != nil && reqRev != rev) || (liveRev != nil && rev != liveRev) {
        stale = true; self.afterId = ""
        loadFailed = true; failedRevision = reqRev
        clearRequest()
        return .none
      }
      if !afterId.isEmpty && (orderSet.contains(afterId) || afterId != pageJobs.last?.id) {
        pageFailed = true
        clearRequest()
        return .none
      }
      for job in pageJobs {
        cache[job.id] = liveById[job.id] ?? job
        if orderSet.insert(job.id).inserted { order.append(job.id) }
      }
      self.afterId = afterId
      pageFailed = false
      clearRequest()
      for job in liveJobs { cache[job.id] = job }
      TrackBrowser.bridgeAnchor(&self)
      TrackBrowser.appendMissing(&self, liveJobs: liveJobs)
      TrackBrowser.rebuild(&self, liveById: liveById)
      return .reveal
    }

    if !reqAnchor.isEmpty {
      if liveRev.map({ $0 != rev }) == true || (loaded && rev < (revision ?? 0)) {
        stale = true; anchorFailed = true; failedAnchor = reqAnchor
        clearRequest()
        return .none
      }
      if !afterId.isEmpty && afterId != pageJobs.last?.id {
        anchorFailed = true; failedAnchor = reqAnchor
        clearRequest()
        return .none
      }
      let revChanged = revision != nil && revision != rev
      let hadLoadedPrefix = loaded
      if revChanged {
        order = []; orderSet = []; self.afterId = ""; loaded = false; cache = [:]
        loadFailed = false; pageFailed = false; failedRevision = nil
        clearAnchorWindow()
      }
      revision = rev
      stale = liveRev != nil && rev != liveRev
      anchorFailed = false; failedAnchor = ""
      clearRequest()
      if pageJobs.isEmpty {
        clearAnchorWindow()
      } else {
        var nextAnchor = [String]()
        var nextAnchorSet = Set<String>()
        nextAnchor.reserveCapacity(pageJobs.count)
        nextAnchorSet.reserveCapacity(pageJobs.count)
        for job in pageJobs {
          cache[job.id] = liveById[job.id] ?? job
          if nextAnchorSet.insert(job.id).inserted { nextAnchor.append(job.id) }
        }
        anchorId = reqAnchor
        anchorOrder = nextAnchor
        anchorOrderSet = nextAnchorSet
        anchorAfterId = afterId
      }
      for job in liveJobs { cache[job.id] = job }
      TrackBrowser.bridgeAnchor(&self)
      TrackBrowser.appendMissing(&self, liveJobs: liveJobs)
      TrackBrowser.rebuild(&self, liveById: liveById)
      return (hadLoadedPrefix && revChanged && !stale) ? .reloadPrefix : .none
    }

    // Normal prefix page load.
    if liveRev.map({ $0 != rev }) == true || (loaded && rev < (revision ?? 0)) {
      stale = true; loadFailed = true; failedRevision = reqRev
      clearRequest()
      return .none
    }
    if !afterId.isEmpty && afterId != pageJobs.last?.id {
      loadFailed = true; failedRevision = reqRev
      clearRequest()
      return .none
    }
    let sameRevision = (revision == rev)
    if !sameRevision {
      cache = [:]
      clearAnchorWindow()
      anchorFailed = false; failedAnchor = ""
    }
    order = []; orderSet = []
    order.reserveCapacity(pageJobs.count)
    orderSet.reserveCapacity(pageJobs.count)
    for job in pageJobs {
      cache[job.id] = liveById[job.id] ?? job
      if orderSet.insert(job.id).inserted { order.append(job.id) }
    }
    self.afterId = afterId
    revision = rev; loaded = true
    stale = liveRev != nil && rev != liveRev
    loadFailed = false; pageFailed = false; failedRevision = nil
    clearRequest()
    for job in liveJobs { cache[job.id] = job }
    TrackBrowser.bridgeAnchor(&self)
    TrackBrowser.appendMissing(&self, liveJobs: liveJobs)
    TrackBrowser.rebuild(&self, liveById: liveById)
    return .reveal
  }
  mutating func applyRefresh(liveRev: Int?, liveJobs: [SineItem], liveById: [String: SineItem]) -> Bool {
    var shouldReload = false
    if loaded, let liveRev, revision != liveRev {
      stale = true; afterId = ""
      if failedRevision != liveRev {
        loadFailed = false; pageFailed = false; anchorFailed = false; failedAnchor = ""; failedRevision = nil
        if !loading || requestedRevision != liveRev { shouldReload = true }
      }
    } else if !loaded, let liveRev {
      if revision != liveRev {
        clearAnchorWindow()
        anchorFailed = false; failedAnchor = ""
      }
      if failedRevision != liveRev {
        loadFailed = false; anchorFailed = false; failedAnchor = ""; failedRevision = nil
      }
      revision = liveRev
    }
    for job in liveJobs { cache[job.id] = job }
    TrackBrowser.appendMissing(&self, liveJobs: liveJobs)
    TrackBrowser.rebuild(&self, liveById: liveById)
    return shouldReload
  }
}

@MainActor extension BotSlice {
  var matches: [SineItem] { browser.matches }
  func lane(_ botId: String) -> [SineItem] {
    browser.lanes[botId]?.display ?? []
  }
  static func cardItem(from job: SineItem) -> SineItem {
    var fields = job.raw
    fields["id"] = job["cardId"]
    fields["latestJobId"] = job.id
    fields["shortId"] = job["cardShort"]
    if !job["cardName"].isEmpty { fields["name"] = job["cardName"] }
    return SineItem(fields)
  }
  private func liveTrackData(for botId: String) -> ([SineItem], [String: SineItem]) {
    var list = [SineItem]()
    var map = [String: SineItem]()
    for job in jobs where job["botId"] == botId {
      let item: SineItem
      if job["cardId"].isEmpty {
        item = job
      } else if job["cardLatest"] == job.id {
        item = Self.cardItem(from: job)
      } else {
        continue
      }
      list.append(item)
      map[item.id] = item
    }
    return (list, map)
  }
  func loadTrack(_ model: SineSession, _ botId: String, more: Bool = false, anchor: String = "") {
    guard !botId.isEmpty, model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate, !model.isAuthorizingOrConfirming else { return }
    let existing = browser.lanes[botId]
    let rev = snapshotRevision(botId) ?? existing?.revision
    var fields: DeskObject = ["botId": botId, "limit": TrackBrowser.pageLimit]
    if let rev { fields["revision"] = rev }
    let after: String
    let resolvedAnchor: String
    if more {
      guard anchor.isEmpty, let existing, existing.loaded, !existing.stale, !existing.loading, !existing.afterId.isEmpty else { return }
      after = existing.afterId
      resolvedAnchor = ""
      fields["afterId"] = after
    } else if !anchor.isEmpty {
      after = ""
      resolvedAnchor = anchor
      fields["anchorId"] = anchor
      if let existing, existing.loading && existing.requestedAfter.isEmpty && existing.requestedAnchor == anchor && existing.requestedRevision == rev { return }
    } else {
      after = ""
      resolvedAnchor = ""
      // Always rebuild the prefix without discarding an independent same-revision anchor window.
      if let existing, existing.loading && existing.requestedAfter.isEmpty && existing.requestedAnchor.isEmpty && existing.requestedRevision == rev { return }
    }
    browser.beginLoad(botId: botId, rev: rev, after: after, anchor: resolvedAnchor, more: more)
    fields["priority"] = selectedBot == botId
    send(model, "workbench.track", fields)
  }
  func moveTask(_ model: SineSession, _ botId: String, _ jobId: String, _ beforeId: String?) {
    guard let lane = browser.lanes[botId],
      lane.canMove,
      lane.displaySet.contains(jobId),
      beforeId.map(lane.displaySet.contains) ?? true,
      beforeId != jobId,
      let rev = snapshotRevision(botId) ?? lane.revision,
      lane.revision == rev
    else { return }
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
    if operation == "workbench.track", let id = fields["botId"] as? String {
      let reqRev = TrackBrowser.strictInt(fields["revision"])
      let reqAfter = fields["afterId"] as? String ?? ""
      let reqAnchor = fields["anchorId"] as? String ?? ""
      guard let entry = browser.lanes[id],
        entry.loading,
        TrackBrowser.matchesRequest(entry, rev: reqRev, after: reqAfter, anchor: reqAnchor)
      else { return }
      browser.failTrack(botId: id, rev: reqRev, after: reqAfter, anchor: reqAnchor)
    } else if operation == "workbench.search", (fields["query"] as? String ?? "").trimmed == browser.query {
      if browser.searching { browser.searching = false }
    }
  }
  func acceptPage(_ data: SineItem, fields: DeskObject, model: SineSession) {
    guard let botId = fields["botId"] as? String, !botId.isEmpty else { return }
    let reqAfter = fields["afterId"] as? String ?? ""
    let reqAnchor = fields["anchorId"] as? String ?? ""
    let reqRev = TrackBrowser.strictInt(fields["revision"])
    guard let current = browser.lanes[botId],
      current.loading,
      TrackBrowser.matchesRequest(current, rev: reqRev, after: reqAfter, anchor: reqAnchor)
    else { return }
    guard reqAfter.isEmpty || reqAnchor.isEmpty else {
      clearRead("workbench.track", fields: fields)
      return
    }
    let track = data.child("track")
    guard track.raw["jobs"] is [DeskObject],
      let rev = TrackBrowser.strictInt(track.raw["revision"]), rev >= 0
    else {
      clearRead("workbench.track", fields: fields)
      return
    }
    let pageJobs = track.items("jobs")
    guard pageJobs.allSatisfy({ $0["botId"] == botId && !$0.id.isEmpty }) else {
      clearRead("workbench.track", fields: fields)
      return
    }
    let afterId = track["afterId"]
    let liveRev = snapshotRevision(botId)
    let (liveJobs, liveById) = liveTrackData(for: botId)
    let outcome = browser.applyPage(
      botId: botId,
      pageJobs: pageJobs,
      rev: rev,
      afterId: afterId,
      reqRev: reqRev,
      reqAfter: reqAfter,
      reqAnchor: reqAnchor,
      liveRev: liveRev,
      liveJobs: liveJobs,
      liveById: liveById
    )
    switch outcome {
    case .reveal: revealSelected(model, botId)
    case .reloadPrefix: loadTrack(model, botId)
    case .ignored, .none: break
    }
  }

  func revealSelected(_ model: SineSession, _ botId: String) {
    guard selectedBot == botId, browser.query.isEmpty, !target.isEmpty,
      let lane = browser.lanes[botId], !lane.loading, !lane.stale, !lane.pageFailed, !lane.loadFailed,
      !(lane.anchorFailed && lane.failedAnchor == target),
      !lane.orderSet.contains(target), !lane.anchorOrderSet.contains(target), !lane.afterId.isEmpty else { return }
    loadTrack(model, botId, more: true)
  }

  func refreshTracks(_ model: SineSession, reset: Bool) {
    if reset { browser.reset() }
    var revisions = [String: Int]()
    revisions.reserveCapacity(bots.count)
    var keep = Set<String>()
    keep.reserveCapacity(bots.count)
    for bot in bots {
      keep.insert(bot.id)
      if let rev = TrackBrowser.strictInt(bot.raw["orderRevision"]) {
        revisions[bot.id] = rev
      }
    }
    var grouped = [String: [SineItem]]()
    var liveMaps = [String: [String: SineItem]]()
    var targetBot: String?
    let hasTarget = !target.isEmpty
    for job in jobs {
      let botId = job["botId"]
      if hasTarget && targetBot == nil && job.id == target {
        targetBot = botId
      }
      let item: SineItem
      if job["cardId"].isEmpty {
        item = job
      } else if job["cardLatest"] == job.id {
        item = Self.cardItem(from: job)
      } else {
        continue
      }
      keep.insert(botId)
      grouped[botId, default: []].append(item)
      liveMaps[botId, default: [:]][item.id] = item
    }
    if hasTarget && targetBot == nil {
      targetBot = detail?.child("job")["botId"]
    }
    var reloadIds = browser.refresh(
      keep: keep,
      targetBot: targetBot,
      grouped: grouped,
      liveMaps: liveMaps,
      revisions: revisions
    )
    if reset, !selectedBot.isEmpty, keep.contains(selectedBot), !reloadIds.contains(selectedBot) {
      reloadIds.append(selectedBot)
    }
    for botId in reloadIds { loadTrack(model, botId) }
  }
  private func snapshotRevision(_ botId: String) -> Int? {
    guard let bot = bots.first(where: { $0.id == botId }) else { return nil }
    return TrackBrowser.strictInt(bot.raw["orderRevision"])
  }
}
