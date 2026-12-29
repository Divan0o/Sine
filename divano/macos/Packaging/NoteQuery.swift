import Foundation

// One bounded request on stdin. No paths or search text are placed in argv.
// Selecting, switching and disconnecting a vault are native UI actions only.
@main
enum NoteQuery {
  private struct Request: Decodable {
    let op: String
    let selection: UUID?
    let path, query: String?
    let page, limit, offset: Int?
  }

  private static func run() throws -> Data {
    var input = Data()
    while let block = try FileHandle.standardInput.read(upToCount: 16385 - input.count),
      !block.isEmpty
    {
      input.append(block)
      if input.count > 16384 { throw NoteError.invalid }
    }
    guard let env = ProcessInfo.processInfo.environment["HOME"], env.hasPrefix("/"),
      let object = try JSONSerialization.jsonObject(with: input) as? [String: Any],
      !object.values.contains(where: { $0 is NSNull })
    else { throw NoteError.invalid }
    #if !SINE_CHECKS
    guard let entry = getpwuid(getuid()), let directory = entry.pointee.pw_dir,
      String(cString: directory) == env
    else { throw NoteError.invalid }
    #endif
    let request = try JSONDecoder().decode(Request.self, from: input)
    let file = URL(fileURLWithPath: env).appendingPathComponent(
      "Library/Application Support/Divano Desk T3/knowledge.json")
    let store = try KnowledgeStore.load(from: file)
    guard request.selection == nil || request.selection == store.id else {
      throw NoteError.unavailable
    }
    let keys = Set(object.keys).subtracting(["op", "selection"])
    let output: Data
    let encoder = JSONEncoder()
    switch request.op {
    case "status" where keys.isEmpty:
      output = try encoder.encode(["name": store.name, "id": store.id.uuidString])
    case "search" where keys.isSubset(of: ["query", "limit", "offset"]):
      guard let query = request.query else { throw NoteError.invalid }
      output = try encoder.encode(
        store.search(query: query, offset: request.offset ?? 0, limit: request.limit ?? 12))
    case "read" where keys.isSubset(of: ["path", "page"]):
      guard let path = request.path else { throw NoteError.invalid }
      output = try encoder.encode(store.read(path: path, page: request.page ?? 1))
    default: throw NoteError.invalid
    }
    guard try KnowledgeStore.load(from: file) == store else { throw NoteError.unavailable }
    return output
  }

  static func main() {
    do {
      let out = try run()
      FileHandle.standardOutput.write(out)
      FileHandle.standardOutput.write(Data([10]))
    } catch {
      FileHandle.standardOutput.write(Data("{\"error\":\"知识库未连接或请求超出读取范围\"}\n".utf8))
      exit(1)
    }
  }
}
