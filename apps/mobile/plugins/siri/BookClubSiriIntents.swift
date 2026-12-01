import AppIntents
internal import BookClubNative
import Foundation

@available(iOS 16.0, *)
struct AskBookClubCalIntent: AppIntent {
  static let title: LocalizedStringResource = "Ask Cal about this book"
  static let openAppWhenRun = false
  // Siri must authenticate. An authenticated initiating device can run this on a locked iPhone.
  // The broker still requires the current Book Club session and the active player's listening place.
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Question", requestValueDialog: "What would you like to ask Cal?")
  var question: String

  func perform() async throws -> some IntentResult & ProvidesDialog {
    try Task.checkCancellation()
    let text = question.trimmingCharacters(in: .whitespacesAndNewlines)
    let reply: String
    if text.isEmpty || text.utf16.count > 400 { reply = "Ask a shorter question" }
    else { reply = try await BookClubSiriBridge.shared.request(action: "cal", text: text) }
    try Task.checkCancellation()
    return .result(dialog: IntentDialog("\(reply)"))
  }
}

@available(iOS 16.0, *)
struct AddBookClubNoteIntent: AppIntent {
  static let title: LocalizedStringResource = "Add a Book Club note"
  static let openAppWhenRun = false
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Note", requestValueDialog: "What would you like to note?")
  var note: String

  func perform() async throws -> some IntentResult & ProvidesDialog {
    try Task.checkCancellation()
    let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
    let reply: String
    if text.isEmpty || text.utf16.count > 2_000 { reply = "Dictate a shorter note" }
    else { reply = try await BookClubSiriBridge.shared.request(action: "note", text: text) }
    try Task.checkCancellation()
    return .result(dialog: IntentDialog("\(reply)"))
  }
}

@available(iOS 16.0, *)
struct BookClubSiriShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: AskBookClubCalIntent(),
      phrases: ["Ask Cal in \(.applicationName)", "Ask Cal about this book in \(.applicationName)"],
      shortTitle: "Ask Cal",
      systemImageName: "sparkles"
    )
    AppShortcut(
      intent: AddBookClubNoteIntent(),
      phrases: ["Add a note in \(.applicationName)", "Save a private note in \(.applicationName)"],
      shortTitle: "Add a private note",
      systemImageName: "note.text"
    )
  }
}
