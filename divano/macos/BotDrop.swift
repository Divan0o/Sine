import SwiftUI

struct BotDrop: DropDelegate {
    static let type = "com.divano.sine.bot-order"
    let target: String
    let ids: [String]
    @Binding var dragging: String?
    let commit: ([String]) -> Void

    static func ordered(_ ids: [String], from: String, to: String) -> [String]? {
        guard !from.isEmpty, !to.isEmpty, from != to,
              !ids.contains(""), Set(ids).count == ids.count,
              let s = ids.firstIndex(of: from),
              let t = ids.firstIndex(of: to)
        else { return nil }
        var next = ids
        let moving = next.remove(at: s)
        next.insert(moving, at: t)
        return next
    }

    private var canAccept: Bool {
        dragging.flatMap { Self.ordered(ids, from: $0, to: target) } != nil
    }

    func validateDrop(info: DropInfo) -> Bool {
        canAccept
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        DropProposal(operation: canAccept ? .move : .forbidden)
    }

    func performDrop(info: DropInfo) -> Bool {
        let from = dragging
        dragging = nil
        guard let from, let next = Self.ordered(ids, from: from, to: target) else { return false }
        commit(next)
        return true
    }
}
