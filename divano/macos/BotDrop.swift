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

    static func orderedByIndex(_ ids: [String], from: String, insertionIndex: Int) -> [String]? {
        guard !from.isEmpty,
              !ids.contains(""),
              Set(ids).count == ids.count,
              let sourceIndex = ids.firstIndex(of: from),
              insertionIndex >= 0,
              insertionIndex <= ids.count
        else { return nil }
        if insertionIndex == sourceIndex || insertionIndex == sourceIndex + 1 { return nil }
        var next = ids
        let moving = next.remove(at: sourceIndex)
        let destination = insertionIndex > sourceIndex ? insertionIndex - 1 : insertionIndex
        next.insert(moving, at: destination)
        return next == ids ? nil : next
    }

    static func movedStep(_ ids: [String], id: String, delta: Int) -> [String]? {
        guard !id.isEmpty,
              delta != 0,
              !ids.contains(""),
              Set(ids).count == ids.count,
              let sourceIndex = ids.firstIndex(of: id)
        else { return nil }
        let destination = sourceIndex + delta
        guard destination >= 0, destination < ids.count else { return nil }
        var next = ids
        let moving = next.remove(at: sourceIndex)
        next.insert(moving, at: destination)
        return next == ids ? nil : next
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
