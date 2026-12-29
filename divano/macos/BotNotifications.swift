import AppKit
import UserNotifications

@MainActor final class BotNotifications: NSObject, UNUserNotificationCenterDelegate {
  private weak var owner: Workbench?
  private var destination: String?
  private var latest = Set<String>()
  private var installed = false

  init(_ owner: Workbench) { self.owner = owner }

  func install() {
    #if !SINE_CHECKS
    UNUserNotificationCenter.current().delegate = self
    installed = true
    #endif
  }

  func update(before: Set<String>, after: Set<String>) {
    latest = after
    if destination != nil { openIfReady() }
    guard installed else { return }
    let center = UNUserNotificationCenter.current()
    let removed = before.subtracting(after).map { "sine.bot." + $0 }
    center.removeDeliveredNotifications(withIdentifiers: removed)
    center.removePendingNotificationRequests(withIdentifiers: removed)
    let added = after.subtracting(before)
    guard !added.isEmpty else { return }
    Task { @MainActor in
      guard (try? await center.requestAuthorization(options: [.alert])) == true else { return }
      for job in added.intersection(latest) {
        let content = UNMutableNotificationContent()
        content.title = "Sine · Needs You"
        content.body = "有任务等待你批准或核对。"
        content.userInfo = ["job":job]
        try? await center.add(UNNotificationRequest(identifier:"sine.bot." + job, content:content, trigger:nil))
      }
    }
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    if let job = response.notification.request.content.userInfo["job"] as? String,
       UUID(uuidString: job) != nil {
      Task { @MainActor in self.route(job) }
    }
    completionHandler()
  }

  func route(_ job: String) {
    destination = job
    owner?.window?.makeKeyAndOrderFront(nil)
    if installed { NSApp.activate(ignoringOtherApps: true) }
    openIfReady()
  }

  func openIfReady() {
    guard let job = destination, let model = owner?.session, model.online, !model.isAwaitingReconnectState,
      model.panel == nil || model.panel?.id == "botInbox", !model.isAuthorizingOrConfirming,
      !model.botSlice.presentingEditor else { return }
    model.showBotReader("botInbox")
    guard model.panel?.id == "botInbox" else { return }
    destination = nil
    model.botSlice.clearReader()
    model.botSlice.target = job
    model.botSlice.send(model, "refresh")
  }
}
